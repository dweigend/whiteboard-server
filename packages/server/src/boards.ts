import type { Database } from "bun:sqlite";
import {
  type Ack,
  type AgentBatch,
  type AgentBatchResult,
  type BoardElementsPage,
  type BoardMetadata,
  type BoardSummary,
  type Bounds,
  type BrowserBatch,
  type CanonicalBoardComment,
  type Element,
  type ImportMermaidRequest,
  LAYOUT_DIAGNOSTIC_LIMIT,
  type LayoutDiagnostic,
  type LiveElement,
  type ReferenceFrame,
  type Scene,
  type Tombstone,
  brokenReferences,
  contentBounds,
  diagnoseLayout,
  elementBounds,
  normalizeStoredElement,
  originOf,
  origin as originSchema,
  referenceFrameMeta,
  repairReferences,
  winsLww,
} from "@whiteboard/shared";
import type {
  createBoard,
  discardOriginOptions,
  listBoardElementsQuery,
  listBoardsQuery,
  patchBoard,
} from "@whiteboard/shared";
import { generateKeyBetween } from "fractional-indexing";
import type { z } from "zod";
import type { Comments } from "./comments";
import { browserReceiptLimit } from "./database";
import { compile, isTextContainer, nextVersion } from "./dsl";
import { BoardConflict, HttpError } from "./errors";
import { compileMermaid } from "./mermaid";
import { rootProjectId } from "./projects";

const fields = `id, name, slug, revision, project_id AS projectId, description,
  feedback_target_id AS feedbackTargetId, agent_id AS agentId, archived_at AS archivedAt,
  created_at AS createdAt, updated_at AS updatedAt`;
type Commit = {
  ack: Ack & Partial<Pick<AgentBatchResult, "diagnostics">>;
  delta: Element[];
  changed: boolean;
  updatedComments: CanonicalBoardComment[];
  importedBounds?: Bounds;
};
type CommandPayload =
  | AgentBatch
  | BrowserBatch
  | ImportMermaidRequest
  | { snapshot: string; expectedRevision: number };

function assetOf(el?: Element) {
  return el && !el.isDeleted && el.type === "image" ? el.fileId : null;
}

export function summarizeReferenceFrames(elements: readonly LiveElement[]): ReferenceFrame[] {
  const children = new Map<string, { count: number; imageIds: Set<string> }>();
  for (const el of elements) {
    if (!el.frameId || el.isDeleted) continue;
    const entry = children.get(el.frameId) ?? { count: 0, imageIds: new Set<string>() };
    entry.count++;
    if (el.type === "image" && el.fileId) entry.imageIds.add(el.fileId);
    children.set(el.frameId, entry);
  }
  const frames: ReferenceFrame[] = [];
  for (const el of elements) {
    if (el.type !== "frame" || el.isDeleted) continue;
    const meta = el.customData?.whiteboard;
    if (typeof meta !== "object" || meta === null || !("ref" in meta)) continue;
    const ref = referenceFrameMeta.safeParse(meta.ref).data;
    if (!ref) continue;
    const entry = children.get(el.id);
    frames.push({
      id: el.id,
      name: typeof el.name === "string" ? el.name : null,
      role: ref.role,
      label: ref.label ?? null,
      bounds: elementBounds(el),
      childCount: entry?.count ?? 0,
      imageAssetIds: entry ? [...entry.imageIds].sort() : [],
    });
  }
  return frames;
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

function matchesLegacyAgentDigest(batch: AgentBatch, stored: string) {
  // Before the unified schema, parsing inserted these two keys into the digest.
  if (digest({ ...batch, elements: [], expectedVersions: {} }) === stored) return true;
  if (!batch.operations.every((op) => op.type === "raw")) return false;
  return (
    digest({
      ...batch,
      operations: [],
      elements: batch.operations.map((op) => op.element),
      expectedVersions: Object.fromEntries(
        batch.operations.flatMap(({ id, expectedVersion }) =>
          expectedVersion === undefined ? [] : [[id, expectedVersion]],
        ),
      ),
    }) === stored
  );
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

  constructor(
    private readonly db: Database,
    private readonly comments: Comments,
  ) {
    db.transaction(() => {
      db.run(
        `INSERT OR IGNORE INTO boards (id, project_id, slug, name, created_at, updated_at)
        VALUES ('default', 'default', 'default', 'Whiteboard', ?, ?)`,
        [Date.now(), Date.now()],
      );
      db.run("INSERT OR IGNORE INTO board_layers VALUES ('default', 'default', 'Default')");
    })();
  }

  create(input: z.output<typeof createBoard>) {
    const id = crypto.randomUUID();
    const { name, slug = id, description = "", feedbackTargetId = null } = input;
    const project = input.projectId ?? rootProjectId;
    return this.db.transaction(() => {
      this.checkProject(project);
      if (this.db.query("SELECT 1 FROM boards WHERE slug = ?").get(slug)) {
        throw new HttpError(409, "Board slug already exists");
      }
      const now = Date.now();
      this.db.run(
        `INSERT INTO boards
        (id, project_id, slug, name, description, feedback_target_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, project, slug, name, description, feedbackTargetId, now, now],
      );
      this.db.run("INSERT INTO board_layers VALUES (?, 'default', 'Default')", [id]);
      return this.getBoard(id);
    })();
  }

  private checkProject(id: string) {
    if (!this.db.query("SELECT 1 FROM projects WHERE id = ?").get(id)) {
      throw new HttpError(404, "Project not found");
    }
  }

  list({ projectId, includeArchived, q }: z.output<typeof listBoardsQuery>) {
    const rows = this.db
      .query<BoardMetadata, [string | null, string | null, number]>(`
      SELECT ${fields} FROM boards WHERE (? IS NULL OR project_id = ?)
      AND (? = 1 OR archived_at IS NULL) ORDER BY updated_at DESC, id
    `)
      .all(projectId ?? null, projectId ?? null, Number(includeArchived ?? false));
    const query = q?.toLowerCase();
    return query
      ? rows.filter(({ name, slug, description }) =>
          [name, slug, description].some((value) => value.toLowerCase().includes(query)),
        )
      : rows;
  }

  patch(id: string, input: z.output<typeof patchBoard>) {
    return this.db.transaction(() => {
      const old = this.getBoard(id);
      if (input.expectedAgentId !== undefined && old.agentId !== input.expectedAgentId) {
        throw new HttpError(409, "Board agent has changed", { currentAgentId: old.agentId });
      }
      const {
        name = old.name,
        description = old.description,
        feedbackTargetId = old.feedbackTargetId,
        agentId = old.agentId,
      } = input;
      const projectId =
        input.projectId === undefined ? old.projectId : (input.projectId ?? rootProjectId);
      this.checkProject(projectId);
      if (agentId !== null && !this.db.query("SELECT 1 FROM agents WHERE id = ?").get(agentId)) {
        throw new HttpError(400, "Agent not found");
      }
      const now = Date.now();
      const archivedAt =
        input.archived === undefined
          ? old.archivedAt
          : input.archived
            ? (old.archivedAt ?? now)
            : null;
      this.db.run(
        `UPDATE boards SET project_id = ?, name = ?, description = ?, feedback_target_id = ?,
        agent_id = ?, archived_at = ?, updated_at = ? WHERE id = ?`,
        [projectId, name, description, feedbackTargetId, agentId, archivedAt, now, id],
      );
      return { board: this.getBoard(id), agentChanged: old.agentId !== agentId };
    })();
  }

  remove(id: string) {
    this.db.transaction(() => {
      this.getBoard(id);
      if (id === "default") throw new HttpError(409, "The default board cannot be deleted");
      if (
        this.db
          .query("SELECT 1 FROM feedback_deliveries WHERE board_id = ? AND status = 'pending'")
          .get(id)
      ) {
        throw new HttpError(409, "A feedback delivery is in progress");
      }
      for (const table of [
        "board_elements",
        "board_tombstones",
        "board_snapshots",
        "board_assets",
        "board_commands",
        "board_layers",
      ]) {
        this.db.run(`DELETE FROM ${table} WHERE board_id = ?`, [id]);
      }
      this.db.run("DELETE FROM boards WHERE id = ?", [id]);
    })();
    this.cache.remove(id);
  }

  getBoard(id: string) {
    const board = this.db
      .query<BoardMetadata, [string]>(`SELECT ${fields} FROM boards WHERE id = ?`)
      .get(id);
    if (!board) throw new HttpError(404, "Board not found");
    return board;
  }

  private liveElements(board: string) {
    return this.db
      .query<{ payload: string }, [string]>(
        "SELECT payload FROM board_elements WHERE board_id = ? ORDER BY json_extract(payload, '$.index'), id",
      )
      .all(board)
      .map(({ payload }) => normalizeStoredElement(JSON.parse(payload) as LiveElement));
  }

  summary(boardId: string): BoardSummary {
    const { name, revision } = this.getBoard(boardId);
    const elements = this.liveElements(boardId);
    const countsByType: BoardSummary["countsByType"] = {};
    const children = new Map<string, number>();
    const frames: BoardSummary["frames"] = [];
    const textItems: BoardSummary["textItems"] = [];
    for (const el of elements) {
      countsByType[el.type] = (countsByType[el.type] ?? 0) + 1;
      if (el.frameId) children.set(el.frameId, (children.get(el.frameId) ?? 0) + 1);
      if (el.type === "frame" || el.type === "magicframe") {
        frames.push({
          id: el.id,
          name: typeof el.name === "string" ? el.name : null,
          bounds: elementBounds(el),
          childCount: 0,
        });
      }
      if (el.type === "text" && typeof el.text === "string" && textItems.length < 100) {
        const preview = el.text.slice(0, 159).replace(/[\uD800-\uDBFF]$/, "");
        textItems.push({
          id: el.id,
          text: el.text.length <= 160 ? el.text : `${preview}…`,
          containerId: el.containerId ?? null,
        });
      }
    }
    for (const frame of frames) frame.childCount = children.get(frame.id) ?? 0;
    const counts = this.comments.counts(boardId);
    return {
      boardId,
      name,
      revision,
      elementCount: elements.length,
      countsByType,
      frames,
      textItems,
      arrowCount: countsByType.arrow ?? 0,
      ...counts,
      referenceFrames: summarizeReferenceFrames(elements),
      bounds: contentBounds(elements),
    };
  }

  elements(board: string, query: z.output<typeof listBoardElementsQuery>): BoardElementsPage {
    const { revision } = this.getBoard(board);
    const filter = `FROM board_elements WHERE board_id = $board
      AND ($type IS NULL OR json_extract(payload, '$.type') = $type)
      AND ($frameId IS NULL OR json_extract(payload, '$.frameId') = $frameId)
      AND ($origin IS NULL OR json_extract(payload, '$.customData.whiteboard.origin') = $origin)
      AND ($ids IS NULL OR id IN (SELECT value FROM json_each($ids)))`;
    const params = {
      $board: board,
      $type: query.type ?? null,
      $frameId: query.frameId ?? null,
      $origin: query.origin ?? null,
      $ids: query.ids ? JSON.stringify(query.ids) : null,
    };
    const total =
      this.db
        .query<{ total: number }, [typeof params]>(`SELECT count(*) AS total ${filter}`)
        .get(params)?.total ?? 0;
    const elements = this.db
      .query<{ payload: string }, [typeof params & { $limit: number; $cursor: number }]>(
        `SELECT payload ${filter} ORDER BY id LIMIT $limit OFFSET $cursor`,
      )
      .all({ ...params, $limit: query.limit, $cursor: query.cursor })
      .map(({ payload }) => normalizeStoredElement(JSON.parse(payload) as LiveElement));
    const offset = query.cursor + elements.length;
    return { revision, total, nextCursor: offset < total ? offset : null, elements };
  }

  read(board: BoardMetadata): Scene {
    const elements = this.liveElements(board.id);
    const tombstones = this.db
      .query<Omit<Tombstone, "isDeleted">, [string]>(
        "SELECT id, version, versionNonce, deletedAt, deleted_revision AS deletedRevision FROM board_tombstones WHERE board_id = ? ORDER BY id",
      )
      .all(board.id)
      .map((el): Tombstone => ({ ...el, isDeleted: true }));
    return {
      id: board.id,
      slug: board.slug,
      name: board.name,
      revision: board.revision,
      agentId: board.agentId,
      elements,
      tombstones,
    };
  }

  readJson(id: string) {
    const cached = this.cache.get(id);
    const board = this.getBoard(id);
    // Always read metadata from SQLite. Project moves can change it without a scene mutation.
    if (cached !== undefined) return cached + JSON.stringify(board).slice(1);
    const { elements, tombstones } = this.read(board);
    const prefix = `${JSON.stringify({ elements, tombstones }).slice(0, -1)},`;
    this.cache.add(id, prefix);
    return prefix + JSON.stringify(board).slice(1);
  }

  snapshots(id: string) {
    this.getBoard(id);
    return this.db
      .query("SELECT id, revision FROM board_snapshots WHERE board_id = ? ORDER BY revision DESC")
      .all(id);
  }

  private conflict(scene: Scene, message: string, ids: readonly string[] = []): never {
    const currentElements = [...scene.elements, ...scene.tombstones];
    const versions = new Map(currentElements.map(({ id, version }) => [id, version]));
    const conflicts = [...new Set(ids)].map((id) => ({ id, version: versions.get(id) ?? 0 }));
    throw new BoardConflict(message, scene.revision, currentElements, conflicts);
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
    payload: CommandPayload | null,
    changes: (scene: Scene, current: ReadonlyMap<string, Element>) => Element[],
    browserBase?: number,
  ): Commit {
    const agent = payload && "operations" in payload ? payload : undefined;
    const semantic = channel === "agent" || channel === "mermaid";
    const key = payload === null ? null : digest(payload);
    const result = this.db.transaction(() => {
      const stored =
        key === null
          ? null
          : this.db
              .query<{ digest: string; response: string }, [string, string, string]>(
                "SELECT digest, response FROM board_commands WHERE board_id = ? AND channel = ? AND command_id = ?",
              )
              .get(board, channel, commandId);
      const scene = this.read(this.getBoard(board));
      const current = new Map([...scene.elements, ...scene.tombstones].map((el) => [el.id, el]));
      if (stored) {
        if (stored.digest !== key && !(agent && matchesLegacyAgentDigest(agent, stored.digest)))
          this.conflict(
            scene,
            "Command ID was reused with a different payload",
            agent?.operations.map(({ id }) => id),
          );
        const receipt = JSON.parse(stored.response) as {
          accepted: string[];
          relevant: string[];
          repairedBindings?: LayoutDiagnostic[];
          importedBounds?: Bounds;
        };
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
            ...(semantic
              ? {
                  diagnostics: [
                    ...(receipt.repairedBindings ?? []),
                    ...diagnoseLayout(scene.elements, new Set(receipt.relevant)),
                  ].slice(0, LAYOUT_DIAGNOSTIC_LIMIT),
                }
              : {}),
          },
          importedBounds: receipt.importedBounds,
          delta: [],
          changed: false,
          updatedComments: [],
        };
      }
      const live = new Map(scene.elements.map((el) => [el.id, el]));
      const submitted = changes(scene, current);
      if (channel === "discard" && submitted.length === 0) {
        return {
          ack: {
            type: "ack",
            batchId: commandId,
            revision: scene.revision,
            accepted: [],
            canonicalElements: [],
          },
          changed: false,
          delta: [],
          updatedComments: [],
        };
      }
      const accepted: string[] = [];
      const updated = new Map<string, Element>();
      let lastIndex = scene.elements.at(-1)?.index ?? null;
      for (let el of submitted) {
        const previous = current.get(el.id);
        if (
          !winsLww(el, previous) ||
          (semantic && previous !== undefined && el.version <= previous.version) ||
          (browserBase !== undefined &&
            previous?.isDeleted &&
            !el.isDeleted &&
            (el.version <= previous.version || browserBase < (previous.deletedRevision ?? 0)))
        ) {
          if (channel !== "browser")
            this.conflict(scene, "Raw element version does not advance", [el.id]);
          continue;
        }
        if (el.isDeleted) {
          el = {
            ...el,
            deletedAt: previous?.isDeleted ? (previous.deletedAt ?? Date.now()) : Date.now(),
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
      if (semantic) {
        const labels = new Set<string>();
        for (const el of live.values()) {
          if (el.type !== "text" || !el.containerId) continue;
          if (labels.has(el.containerId)) throw new HttpError(400, "Container already has a label");
          labels.add(el.containerId);
        }
        const semanticUpdates = new Map(
          agent?.operations.flatMap((op) => (op.type === "update" ? [[op.id, op] as const] : [])),
        );
        for (const el of updated.values()) {
          if (el.isDeleted) continue;
          const patch = semanticUpdates.get(el.id);
          const broken = brokenReferences(el, live);
          if (patch) {
            // Inherited links can be cleared by reconciliation after a deletion in the same batch.
            if (patch.frameId !== undefined && broken.includes("frameId")) {
              throw new HttpError(400, "Invalid element reference");
            }
            continue;
          }
          if (
            broken.length ||
            el.boundElements?.some(({ id, type }) => {
              const child = live.get(id);
              if (child?.type !== type) return true;
              return type === "text"
                ? child.containerId !== el.id
                : child.startBinding?.elementId !== el.id && child.endBinding?.elementId !== el.id;
            })
          ) {
            throw new HttpError(400, "Invalid element reference");
          }
        }
      }
      const repairedBindings: LayoutDiagnostic[] = [];
      for (const repaired of repairReferences(live)) {
        if (
          semantic &&
          repaired.type === "arrow" &&
          repairedBindings.length < LAYOUT_DIAGNOSTIC_LIMIT
        ) {
          const previous = live.get(repaired.id);
          for (const [endpoint, field] of [
            ["start", "startBinding"],
            ["end", "endBinding"],
          ] as const) {
            if (previous?.[field] && repaired[field] === null) {
              repairedBindings.push({
                type: "broken_arrow_reference",
                elementId: repaired.id,
                endpoint,
              });
            }
          }
        }
        const canonical = {
          ...repaired,
          version: nextVersion(repaired.version),
          versionNonce: 0,
          updated: Date.now(),
        };
        updated.set(repaired.id, canonical);
        live.set(repaired.id, canonical);
      }

      if (semantic || channel === "discard") this.saveSnapshot(scene);
      const updatedComments: CanonicalBoardComment[] = [];
      for (const el of updated.values()) {
        const prior = current.get(el.id);
        this.write(board, el, prior);
        if (el.isDeleted && prior && !prior.isDeleted) {
          for (const comment of this.comments.orphan(board, prior)) updatedComments.push(comment);
        } else if (prior?.isDeleted && !el.isDeleted) {
          for (const comment of this.comments.restoreAnchor(board, el.id)) {
            updatedComments.push(comment);
          }
        }
      }
      const revision = scene.revision + (updated.size || channel === "restore" ? 1 : 0);
      if (revision !== scene.revision) {
        this.db.run("UPDATE boards SET revision = ?, updated_at = ? WHERE id = ?", [
          revision,
          Date.now(),
          board,
        ]);
      }
      const relevant = new Set([...submitted.map(({ id }) => id), ...updated.keys()]);
      const canonicalElements = [...relevant].flatMap((id) => {
        const el = updated.get(id) ?? current.get(id);
        return el ? [el] : [];
      });
      const ack: Commit["ack"] = {
        type: "ack",
        batchId: commandId,
        revision,
        accepted,
        canonicalElements,
        ...(semantic
          ? {
              diagnostics: [
                ...repairedBindings,
                ...diagnoseLayout([...live.values()], new Set(updated.keys())),
              ].slice(0, LAYOUT_DIAGNOSTIC_LIMIT),
            }
          : {}),
        ...(revision === scene.revision ? { replayed: true } : {}),
      };
      const importedBounds =
        channel === "mermaid"
          ? (contentBounds(
              submitted.filter((element): element is LiveElement => !element.isDeleted),
            ) ?? undefined)
          : undefined;
      if (key !== null)
        this.db.run("INSERT INTO board_commands VALUES (?, ?, ?, ?, ?)", [
          board,
          channel,
          commandId,
          key,
          JSON.stringify({
            accepted,
            relevant: [...relevant],
            importedBounds,
            ...(repairedBindings.length > 0 && {
              repairedBindings: repairedBindings.slice(0, LAYOUT_DIAGNOSTIC_LIMIT),
            }),
          }),
        ]);
      // Agent and restore idempotency keys are retained for the lifetime of the board.
      if (channel === "browser") {
        this.db.run(
          `DELETE FROM board_commands WHERE rowid IN (
            SELECT rowid FROM board_commands WHERE board_id = ? AND channel = 'browser'
            ORDER BY rowid DESC LIMIT -1 OFFSET ?
          )`,
          [board, browserReceiptLimit],
        );
      }
      return {
        ack,
        importedBounds,
        delta: [...updated.values()],
        changed: revision !== scene.revision,
        updatedComments,
      };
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
      const labels = new Map<string, LiveElement>();
      for (const el of scene.elements) {
        if (el.type === "text" && el.containerId) labels.set(el.containerId, el);
      }
      const mismatches = new Set<string>();
      let missingUpdate = false;
      let missingTextVersion = false;
      for (const op of batch.operations) {
        const { id, expectedVersion } = op;
        const prior = current.get(id);
        if (
          expectedVersion !== undefined &&
          (prior || op.type !== "update") &&
          expectedVersion !== (prior?.version ?? 0)
        ) {
          mismatches.add(id);
        }
        if (op.type !== "update") continue;
        if (!prior || prior.isDeleted) {
          missingUpdate = true;
          continue;
        }
        if (op.text === undefined || !isTextContainer(prior)) continue;
        const label = labels.get(id);
        if (!label) continue;
        if (op.expectedTextVersion === undefined) {
          missingTextVersion ||= batch.baseRevision === undefined;
        } else if (op.expectedTextVersion !== label.version) {
          mismatches.add(label.id);
        }
      }
      if (mismatches.size) this.conflict(scene, "Element version changed", [...mismatches].sort());
      const operationIds = batch.operations.map(({ id }) => id);
      if (batch.baseRevision !== undefined && batch.baseRevision !== scene.revision) {
        this.conflict(scene, "Base revision changed", operationIds);
      }
      if (missingUpdate) throw new HttpError(404, "Live element not found");
      if (missingTextVersion)
        throw new HttpError(
          400,
          "Provide baseRevision or expectedTextVersion for bound label text",
        );
      try {
        return compile(batch, current);
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) {
          this.conflict(scene, error.message, operationIds);
        }
        throw error;
      }
    });
  }

  importMermaid(board: string, input: ImportMermaidRequest, publish: (result: Commit) => unknown) {
    const diagram = compileMermaid(input, `mermaid_${crypto.randomUUID()}`);
    const commandId = input.idempotencyKey ?? crypto.randomUUID();
    const result = this.commit(
      board,
      "mermaid",
      commandId,
      input.idempotencyKey ? input : null,
      (scene, current) => {
        if (input.expectedRevision !== undefined && input.expectedRevision !== scene.revision) {
          this.conflict(scene, "Expected revision changed");
        }
        const existing = contentBounds(scene.elements);
        const x = input.x ?? (existing ? existing.x + existing.width + 120 : 100);
        const y = input.y ?? existing?.y ?? 100;
        if (![x, y, x + diagram.bounds.width, y + diagram.bounds.height].every(Number.isFinite)) {
          throw new HttpError(400, "Mermaid placement exceeds finite board coordinates");
        }
        return compile(
          {
            idempotencyKey: commandId,
            operations: diagram.operations.map((op) => ({
              ...op,
              x: x + (op.x - diagram.bounds.x),
              y: y + (op.y - diagram.bounds.y),
            })),
          },
          current,
        );
      },
    );
    const bounds = result.importedBounds;
    if (!bounds) throw new Error("Missing Mermaid import bounds");
    publish(result);
    return {
      boardId: board,
      revision: result.ack.revision,
      diagramType: diagram.diagramType,
      createdIds: result.ack.accepted,
      bounds,
      diagnostics: result.ack.diagnostics ?? [],
    };
  }

  discardOrigin(
    boardId: string,
    origin: string,
    options?: z.output<typeof discardOriginOptions>,
    publish?: (commit: Commit) => void,
  ) {
    if (!originSchema.safeParse(origin).success) throw new HttpError(400, "Invalid origin");
    const result = this.commit(boardId, "discard", crypto.randomUUID(), null, (scene) => {
      if (options?.expectedRevision !== undefined && options.expectedRevision !== scene.revision) {
        this.conflict(scene, "Board revision changed");
      }
      return scene.elements
        .filter((el) => !el.isDeleted && originOf(el) === origin)
        .map(
          (el): Tombstone => ({
            id: el.id,
            version: nextVersion(el.version),
            versionNonce: 0,
            isDeleted: true,
          }),
        );
    });
    publish?.(result);
    return {
      boardId,
      origin,
      deletedIds: result.ack.accepted,
      revision: result.ack.revision,
      changed: result.changed,
    };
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
