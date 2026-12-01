import type { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import type {
  BoardComment,
  FeedbackDelivery,
  FeedbackEnvelope,
  FeedbackTargetConfig,
  LiveElement,
  Scene,
  sendFeedback,
} from "@whiteboard/shared";
import type { z } from "zod";
import type { Assets } from "./assets";
import type { Boards } from "./boards";
import type { Comments } from "./comments";
import { HttpError } from "./errors";

const historyLimit = 50;
const fields = `id AS deliveryId, board_id AS boardId, target_id AS targetId, status, attempts,
  http_status AS httpStatus, last_error AS lastError, screenshot_sha256 AS pngSha256,
  created_at AS createdAt, updated_at AS updatedAt`;
type StoredDelivery = FeedbackDelivery & { envelopeJson: string };
type Attempt = StoredDelivery & { signAfter?: number };
type FeedbackInput = z.output<typeof sendFeedback>;

function summarize({ elements }: Scene) {
  const byId = new Map(elements.map((el) => [el.id, el]));
  const labels = new Map<string, string>();
  for (const el of elements) {
    if (el.containerId && el.type === "text" && typeof el.text === "string") {
      labels.set(el.containerId, el.text);
    }
  }
  const text = (el: LiveElement) =>
    labels.get(el.id) ??
    (typeof el.text === "string" ? el.text : typeof el.name === "string" ? el.name : null);
  const endpoint = (binding: LiveElement["startBinding"]) => {
    const el = binding && byId.get(binding.elementId);
    return el ? { elementId: el.id, text: text(el) } : null;
  };
  const items: FeedbackEnvelope["items"] = [];
  const arrows: FeedbackEnvelope["arrows"] = [];
  for (const el of elements) {
    const item = {
      id: el.id,
      type: el.type,
      text: text(el),
      x: el.x ?? 0,
      y: el.y ?? 0,
      width: el.width ?? 0,
      height: el.height ?? 0,
    };
    if (el.type === "arrow") {
      arrows.push({
        ...item,
        type: "arrow",
        from: endpoint(el.startBinding),
        to: endpoint(el.endBinding),
      });
    } else {
      items.push(item);
    }
  }
  return { items, arrows };
}

function threads(comments: BoardComment[]): FeedbackEnvelope["comments"] {
  const groups = new Map<string, FeedbackEnvelope["comments"][number]>();
  for (const comment of comments) {
    const { threadId, anchor, orphaned, resolved } = comment;
    let group = groups.get(threadId);
    if (!group) {
      group = { threadId, anchor, orphaned, resolved, comments: [] };
      groups.set(threadId, group);
    }
    group.comments.push(comment);
  }
  return [...groups.values()];
}

export class Feedback {
  private readonly targets: Map<string, FeedbackTargetConfig>;

  constructor(
    private readonly db: Database,
    private readonly boards: Boards,
    private readonly comments: Comments,
    private readonly assets: Assets,
    targets: FeedbackTargetConfig[],
    private readonly base?: string,
  ) {
    this.targets = new Map(targets.map((target) => [target.id, target]));
  }

  recover() {
    // An interrupted request may already have reached its target. Let the operator retry the same ID.
    this.db.transaction(() => {
      this.db.run(
        `UPDATE feedback_deliveries SET status = 'failed',
        last_error = 'Interrupted by server restart', updated_at = ? WHERE status = 'pending'`,
        [Date.now()],
      );
      const boards = this.db
        .query<{ boardId: string }, []>(
          "SELECT DISTINCT board_id AS boardId FROM feedback_deliveries",
        )
        .all();
      for (const { boardId } of boards) this.prune(boardId);
    })();
  }

  metadata() {
    return [...this.targets.values()].map(({ id, name, format }) => ({
      id,
      name: name ?? id,
      format,
    }));
  }

  target(id: string | null | undefined) {
    const target = id && this.targets.get(id);
    if (!target) throw new HttpError(400, "A configured feedback target is required");
    return target;
  }

  list(board: string) {
    this.boards.getBoard(board);
    return this.db
      .query<FeedbackDelivery, [string, number]>(`SELECT ${fields}
      FROM feedback_deliveries WHERE board_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(board, historyLimit);
  }

  private prune(board: string) {
    this.db.run(
      `
      DELETE FROM feedback_deliveries WHERE rowid IN (
        SELECT rowid FROM feedback_deliveries WHERE board_id = ? AND status IN ('delivered', 'failed')
        ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
      )
    `,
      [board, historyLimit],
    );
  }

  private get(board: string, id: string) {
    const delivery = this.db
      .query<StoredDelivery, [string, string]>(`
      SELECT ${fields}, envelope_json AS envelopeJson FROM feedback_deliveries WHERE board_id = ? AND id = ?
    `)
      .get(board, id);
    if (!delivery) throw new HttpError(404, "Feedback delivery not found");
    return delivery;
  }

  private publicUrl(path: string) {
    return this.base ? new URL(path, `${this.base.replace(/\/+$/, "")}/`).href : null;
  }

  private envelope(scene: Scene, input: FeedbackInput, deliveryId: string): FeedbackEnvelope {
    const pngSha256 = input.pngSha256 ?? null;
    return {
      schemaVersion: 1,
      deliveryId,
      createdAt: Date.now(),
      boardId: scene.id,
      boardName: scene.name,
      boardUrl: this.publicUrl(`boards/${scene.id}`),
      boardRevision: scene.revision,
      note: input.note,
      selectedIds: input.selectedIds,
      ...summarize(scene),
      comments: threads(this.comments.list(scene.id)),
      pngSha256,
      screenshotUrl: pngSha256 ? this.publicUrl(`api/assets/${pngSha256}`) : null,
    };
  }

  create(boardId: string, input: FeedbackInput) {
    return this.db.transaction(() => {
      const board = this.boards.getBoard(boardId);
      const scene = this.boards.read(board);
      if (input.expectedRevision !== undefined && input.expectedRevision !== scene.revision) {
        throw new HttpError(409, "Board revision has changed", { currentRevision: scene.revision });
      }
      const target = this.target(input.targetId ?? board.feedbackTargetId);
      if (input.pngSha256) this.assets.screenshot(input.pngSha256);
      const id = crypto.randomUUID();
      const envelope = this.envelope(scene, input, id);
      this.db.run(
        `INSERT INTO feedback_deliveries (
        id, board_id, target_id, status, attempts, envelope_json, screenshot_sha256, created_at, updated_at
      ) VALUES (?, ?, ?, 'pending', 1, ?, ?, ?, ?)`,
        [
          id,
          boardId,
          target.id,
          JSON.stringify(envelope),
          envelope.pngSha256,
          envelope.createdAt,
          envelope.createdAt,
        ],
      );
      return this.get(boardId, id);
    })();
  }

  retry(board: string, id: string) {
    return this.db.transaction(() => {
      const delivery = this.get(board, id);
      if (delivery.status !== "failed")
        throw new HttpError(409, "Only failed deliveries can be retried");
      const { secret } = this.target(delivery.targetId);
      this.db.run(
        `UPDATE feedback_deliveries SET status = 'pending', attempts = attempts + 1,
        http_status = NULL, last_error = NULL, updated_at = ? WHERE id = ?`,
        [Date.now(), id],
      );
      return {
        ...this.get(board, id),
        signAfter: secret ? (Math.floor(delivery.updatedAt / 1000) + 1) * 1000 : undefined,
      };
    })();
  }

  async dispatch(delivery: Attempt): Promise<FeedbackDelivery> {
    const { targetId, deliveryId, boardId, envelopeJson, pngSha256 } = delivery;
    const target = this.target(targetId);
    const { secret } = target;
    // Unix timestamps have one-second resolution. A fast retry can otherwise reuse the signature.
    const wait = (delivery.signAfter ?? 0) - Date.now();
    if (wait > 0) await Bun.sleep(Math.min(wait, 1000));
    const headers = new Headers({ "X-Whiteboard-Delivery-Id": deliveryId });
    let httpStatus: number | null = null;
    let lastError: string | null = null;
    const signal = AbortSignal.timeout(target.timeoutMs);
    try {
      if (secret) {
        const hmac = (bytes: string) => createHmac("sha256", secret).update(bytes).digest("hex");
        const timestamp = String(Math.floor(Date.now() / 1000));
        headers.set("X-Whiteboard-Timestamp", timestamp);
        headers.set("X-Whiteboard-Signature", `sha256=${hmac(`${timestamp}.${envelopeJson}`)}`);
        if (target.signatureHeader) {
          headers.set(
            target.signatureHeader,
            (target.signaturePrefix ?? "sha256=") + hmac(envelopeJson),
          );
        }
      }
      let body: string | FormData = envelopeJson;
      if (target.format === "multipart") {
        body = new FormData();
        body.set("envelope", envelopeJson);
        if (pngSha256) {
          const { file } = this.assets.screenshot(pngSha256);
          body.set("screenshot", file, "screenshot.png");
        }
      } else {
        headers.set("Content-Type", "application/json");
      }
      const response = await fetch(target.url, {
        method: "POST",
        headers,
        body,
        signal,
        redirect: "manual",
      });
      httpStatus = response.status;
      if (!response.ok) lastError = `Feedback target returned HTTP ${response.status}`;
      // Ignore the receiver's body. It may be unbounded or contain sensitive data.
      void response.body?.cancel().catch(() => {});
    } catch {
      lastError = signal.aborted ? "Feedback target timed out" : "Feedback request failed";
    }
    return this.db.transaction(() => {
      this.db.run(
        `UPDATE feedback_deliveries SET status = ?, http_status = ?, last_error = ?,
        updated_at = ? WHERE id = ?`,
        [lastError ? "failed" : "delivered", httpStatus, lastError, Date.now(), deliveryId],
      );
      const { envelopeJson: _stored, ...receipt } = this.get(boardId, deliveryId);
      this.prune(boardId);
      return receipt;
    })();
  }
}
