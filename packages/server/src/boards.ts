import type { Database } from "bun:sqlite";
import {
  type Ack,
  type AgentBatch,
  type BrowserBatch,
  type Element,
  type LiveElement,
  type Scene,
  type Tombstone,
  brokenReferences,
  normalizeStoredElement,
  repairReferences,
  winsLww,
} from "@whiteboard/shared";
import { generateKeyBetween } from "fractional-indexing";
import { compile, nextVersion } from "./dsl";
import { HttpError } from "./errors";

type Board = Omit<Scene, "elements" | "tombstones">;
type Commit = { ack: Ack; delta: Element[]; changed: boolean };

function assetOf(el?: Element) {
  return el && !el.isDeleted && el.type === "image" ? el.fileId : null;
}

function digest(value: unknown) {
  const serialized = JSON.stringify(value, (_key, entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    return Object.fromEntries(
      Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
  return new Bun.CryptoHasher("sha256").update(serialized).digest("hex");
}

class SceneCache {
  private size = 0;
  private entries = new Map<string, { bytes: number; json: string }>();

  get(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.entries.set(id, entry);
    return entry.json;
  }

  remove(id: string) {
    const entry = this.entries.get(id);
    if (entry) this.size -= entry.bytes;
    this.entries.delete(id);
  }

  add(id: string, json: string) {
    // Strings may use UTF-16 in memory.
    const bytes = json.length * 2;
    const limit = 32 * 1024 * 1024;
    if (bytes > limit) return;
    this.remove(id);
    for (const key of this.entries.keys()) {
      if (this.size + bytes <= limit) break;
      this.remove(key);
    }
    this.entries.set(id, { bytes, json });
    this.size += bytes;
  }
}

export class Boards {
  private cache = new SceneCache();

  constructor(private readonly db: Database) {
    db.transaction(() => {
      db.run(
        "INSERT OR IGNORE INTO boards VALUES ('default', 'default', 'default', 'Whiteboard', 0)",
      );
      db.run("INSERT OR IGNORE INTO board_layers VALUES ('default', 'default', 'Default')");
    })();
  }

  create(name: string, slug: string = crypto.randomUUID()): Board {
    const id = crypto.randomUUID();
    this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM boards WHERE slug = ?").get(slug)) {
        throw new HttpError(409, "Board slug already exists");
      }
      this.db.run("INSERT INTO boards VALUES (?, 'default', ?, ?, 0)", [id, slug, name]);
      this.db.run("INSERT INTO board_layers VALUES (?, 'default', 'Default')", [id]);
    })();
    return { id, name, slug, revision: 0 };
  }

  getBoard(id: string) {
    const board = this.db
      .query<Board, [string]>("SELECT id, name, slug, revision FROM boards WHERE id = ?")
      .get(id);
    if (!board) throw new HttpError(404, "Board not found");
    return board;
  }

  private read(board: Board): Scene {
    const elements = this.db
      .query<{ payload: string }, [string]>(
        "SELECT payload FROM board_elements WHERE board_id = ? ORDER BY json_extract(payload, '$.index'), id",
      )
      .all(board.id)
      .map(({ payload }) => normalizeStoredElement(JSON.parse(payload) as LiveElement));
    const tombstones = this.db
      .query<Omit<Tombstone, "isDeleted">, [string]>(
        "SELECT id, version, versionNonce, deletedAt, deleted_revision AS deletedRevision FROM board_tombstones WHERE board_id = ? ORDER BY id",
      )
      .all(board.id)
      .map((el): Tombstone => ({ ...el, isDeleted: true }));
    return { ...board, elements, tombstones };
  }

  readJson(id: string) {
    const cached = this.cache.get(id);
    if (cached !== undefined) return cached;
    const json = JSON.stringify(this.read(this.getBoard(id)));
    this.cache.add(id, json);
    return json;
  }

  snapshots(id: string) {
    this.getBoard(id);
    return this.db
      .query("SELECT id, revision FROM board_snapshots WHERE board_id = ? ORDER BY revision DESC")
      .all(id);
  }

  private conflict(scene: Scene, message: string): never {
    throw new HttpError(409, message, {
      currentRevision: scene.revision,
      currentElements: [...scene.elements, ...scene.tombstones],
    });
  }

  private saveSnapshot(scene: Scene) {
    const id = crypto.randomUUID();
    this.db.run("INSERT INTO board_snapshots VALUES (?, ?, ?, ?)", [
      id,
      scene.id,
      scene.revision,
      JSON.stringify(scene.elements),
    ]);
    for (const el of scene.elements) {
      const fileId = assetOf(el);
      if (fileId) this.linkAsset(scene.id, "snapshot", id, fileId);
    }
    const expired = this.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM board_snapshots WHERE board_id = ? ORDER BY revision DESC, rowid DESC LIMIT -1 OFFSET 20",
      )
      .all(scene.id);
    for (const old of expired) {
      this.db.run(
        "DELETE FROM board_assets WHERE board_id = ? AND kind = 'snapshot' AND owner_id = ?",
        [scene.id, old.id],
      );
      this.db.run("DELETE FROM board_snapshots WHERE id = ?", [old.id]);
    }
  }

  private linkAsset(board: string, kind: string, owner: string, hash: string) {
    this.db.run("INSERT OR IGNORE INTO board_assets VALUES (?, ?, ?, ?)", [
      board,
      kind,
      owner,
      hash,
    ]);
  }

  private write(board: string, el: Element, prior?: Element) {
    if (el.isDeleted) {
      const oldFile = assetOf(prior);
      if (oldFile) this.linkAsset(board, "tombstone", el.id, oldFile);
      this.db.run("DELETE FROM board_elements WHERE board_id = ? AND id = ?", [board, el.id]);
      this.db.run(
        `INSERT INTO board_tombstones VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(board_id, id) DO UPDATE SET version=excluded.version,
        versionNonce=excluded.versionNonce, deletedAt=excluded.deletedAt,
        deleted_revision=excluded.deleted_revision`,
        [
          board,
          el.id,
          el.version,
          el.versionNonce,
          el.deletedAt ?? Date.now(),
          el.deletedRevision ?? 0,
        ],
      );
    } else {
      if (prior?.isDeleted) {
        this.db.run("DELETE FROM board_tombstones WHERE board_id = ? AND id = ?", [board, el.id]);
        this.db.run(
          "DELETE FROM board_assets WHERE board_id = ? AND kind = 'tombstone' AND owner_id = ?",
          [board, el.id],
        );
      }
      this.db.run(
        `INSERT INTO board_elements VALUES (?, ?, ?)
        ON CONFLICT(board_id, id) DO UPDATE SET payload=excluded.payload`,
        [board, el.id, JSON.stringify(el)],
      );
    }
    const file = assetOf(el);
    if (file !== assetOf(prior)) {
      if (file) this.linkAsset(board, "element", el.id, file);
      this.db.run(
        `DELETE FROM board_assets WHERE board_id = ? AND kind = 'element' AND owner_id = ?
        AND sha256 != ?`,
        [board, el.id, file ?? ""],
      );
    }
  }

  private commit(
    board: string,
    channel: string,
    commandId: string,
    payload: unknown,
    changes: (scene: Scene, current: ReadonlyMap<string, Element>) => Element[],
    browserBase?: number,
  ): Commit {
    const key = digest(payload);
    const result = this.db.transaction(() => {
      const stored = this.db
        .query<{ digest: string; response: string }, [string, string, string]>(
          "SELECT digest, response FROM board_commands WHERE board_id = ? AND channel = ? AND command_id = ?",
        )
        .get(board, channel, commandId);
      const scene = this.read(this.getBoard(board));
      const current = new Map([...scene.elements, ...scene.tombstones].map((el) => [el.id, el]));
      if (stored) {
        if (stored.digest !== key)
          this.conflict(scene, "Command ID was reused with a different payload");
        const receipt = JSON.parse(stored.response) as { accepted: string[]; relevant: string[] };
        const canonicalElements = receipt.relevant.flatMap((id) => {
          const el = current.get(id);
          return el ? [el] : [];
        });
        return {
          ack: {
            type: "ack",
            batchId: commandId,
            revision: scene.revision,
            accepted: receipt.accepted,
            replayed: true,
            canonicalElements,
          },
          delta: [],
          changed: false,
        };
      }
      const live = new Map(scene.elements.map((el) => [el.id, el]));
      const submitted = changes(scene, current);
      const accepted: string[] = [];
      const updated = new Map<string, Element>();
      let lastIndex = scene.elements.at(-1)?.index ?? null;
      for (let el of submitted) {
        const previous = current.get(el.id);
        if (
          !winsLww(el, previous) ||
          (channel === "agent" && previous !== undefined && el.version <= previous.version) ||
          (browserBase !== undefined &&
            previous?.isDeleted &&
            !el.isDeleted &&
            (el.version <= previous.version || browserBase < (previous.deletedRevision ?? 0)))
        ) {
          if (channel !== "browser") this.conflict(scene, "Raw element version does not advance");
          continue;
        }
        if (el.isDeleted) {
          el = {
            ...el,
            deletedAt: Date.now(),
            deletedRevision: previous?.isDeleted
              ? (previous.deletedRevision ?? scene.revision)
              : scene.revision + 1,
          };
          live.delete(el.id);
        } else {
          const fileId = assetOf(el);
          if (fileId) {
            if (!this.db.query("SELECT 1 FROM assets WHERE sha256 = ?").get(fileId)) {
              throw new HttpError(400, "Image fileId has not been uploaded");
            }
            if (el.status === "pending") el = { ...el, status: "saved" };
          }
          if (!el.index) {
            lastIndex = generateKeyBetween(lastIndex, null);
            el = { ...el, index: lastIndex };
          } else if (lastIndex === null || el.index > lastIndex) {
            lastIndex = el.index;
          }
          live.set(el.id, el);
        }
        updated.set(el.id, el);
        accepted.push(el.id);
      }
      if (channel === "agent") {
        const labels = new Set<string>();
        for (const el of live.values()) {
          if (el.type !== "text" || !el.containerId) continue;
          if (labels.has(el.containerId)) throw new HttpError(400, "Container already has a label");
          labels.add(el.containerId);
        }
        for (const el of updated.values()) {
          if (
            !el.isDeleted &&
            (brokenReferences(el, live).length ||
              el.boundElements?.some(({ id, type }) => {
                const child = live.get(id);
                if (child?.type !== type) return true;
                return type === "text"
                  ? child.containerId !== el.id
                  : child.startBinding?.elementId !== el.id &&
                      child.endBinding?.elementId !== el.id;
              }))
          ) {
            throw new HttpError(400, "Invalid element reference");
          }
        }
      }
      for (const repaired of repairReferences(live)) {
        updated.set(repaired.id, {
          ...repaired,
          version: nextVersion(repaired.version),
          versionNonce: 0,
          updated: Date.now(),
        });
      }

      if (channel === "agent") this.saveSnapshot(scene);
      for (const el of updated.values()) this.write(board, el, current.get(el.id));
      const revision = scene.revision + (updated.size || channel === "restore" ? 1 : 0);
      if (revision !== scene.revision) {
        this.db.run("UPDATE boards SET revision = ? WHERE id = ?", [revision, board]);
      }
      const relevant = new Set([...submitted.map(({ id }) => id), ...updated.keys()]);
      const canonicalElements = [...relevant].flatMap((id) => {
        const el = updated.get(id) ?? current.get(id);
        return el ? [el] : [];
      });
      const ack: Ack = {
        type: "ack",
        batchId: commandId,
        revision,
        accepted,
        canonicalElements,
        ...(revision === scene.revision ? { replayed: true } : {}),
      };
      this.db.run("INSERT INTO board_commands VALUES (?, ?, ?, ?, ?)", [
        board,
        channel,
        commandId,
        key,
        JSON.stringify({ accepted, relevant: [...relevant] }),
      ]);
      return { ack, delta: [...updated.values()], changed: revision !== scene.revision };
    })();
    this.cache.remove(board);
    return result;
  }

  browser(board: string, batch: BrowserBatch) {
    return this.commit(
      board,
      "browser",
      batch.batchId,
      batch,
      (scene) => {
        if (batch.baseRevision > scene.revision)
          this.conflict(scene, "Base revision is ahead of the board");
        return batch.elements;
      },
      batch.baseRevision,
    );
  }

  agent(board: string, batch: AgentBatch) {
    return this.commit(board, "agent", batch.idempotencyKey, batch, (scene, current) => {
      if (batch.baseRevision !== undefined && batch.baseRevision !== scene.revision) {
        this.conflict(scene, "Base revision changed");
      }
      const expected = [
        ...Object.entries(batch.expectedVersions),
        ...batch.operations.map((op) => [op.id, op.expectedVersion] as const),
      ];
      for (const [id, version] of expected) {
        if (version !== undefined && version !== (current.get(id)?.version ?? 0)) {
          this.conflict(scene, "Element version changed");
        }
      }
      return compile(batch, current);
    });
  }

  restore(board: string, snapshot: string, expectedRevision: number, idempotencyKey: string) {
    return this.commit(
      board,
      "restore",
      idempotencyKey,
      { snapshot, expectedRevision },
      (scene, current) => {
        if (expectedRevision !== scene.revision) this.conflict(scene, "Board revision changed");
        const row = this.db
          .query<{ payload: string }, [string, string]>(
            "SELECT payload FROM board_snapshots WHERE board_id = ? AND id = ?",
          )
          .get(board, snapshot);
        if (!row) throw new HttpError(404, "Restore point not found");
        const elements = (JSON.parse(row.payload) as LiveElement[]).map((el) =>
          normalizeStoredElement(el),
        );
        const restoring = new Set(elements.map(({ id }) => id));
        this.saveSnapshot(scene);
        return [
          ...elements.map((el) => ({
            ...el,
            version: nextVersion(Math.max(el.version, current.get(el.id)?.version ?? 0)),
            versionNonce: 0,
            updated: Date.now(),
          })),
          ...scene.elements
            .filter((el) => !restoring.has(el.id))
            .map(
              (el): Tombstone => ({
                id: el.id,
                version: nextVersion(el.version),
                versionNonce: 0,
                isDeleted: true,
              }),
            ),
        ];
      },
    );
  }
}
