import type { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import {
  type CanonicalBoardComment,
  type FeedbackDelivery,
  type FeedbackEnvelope,
  type FeedbackTargetConfig,
  type LiveElement,
  type Scene,
  contentBounds,
  feedbackDeliverySelection,
  originOf,
  type retryFeedback,
  type sendFeedback,
} from "@whiteboard/shared";
import type { z } from "zod";
import type { Agents } from "./agents";
import type { Assets } from "./assets";
import { type Boards, summarizeReferenceFrames } from "./boards";
import type { Comments } from "./comments";
import { HttpError } from "./errors";

const historyLimit = 50;
const keyedReceiptLimit = 500;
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
      origin: originOf(el),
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

function selectedBounds(elements: Scene["elements"], selectedIds: readonly string[]) {
  const selected = new Set(selectedIds);
  if (!selected.size) return null;
  const children = new Map<string, string[]>();
  for (const el of elements) {
    for (const parent of [el.frameId, el.type === "text" ? el.containerId : null]) {
      if (!parent) continue;
      const ids = children.get(parent) ?? [];
      ids.push(el.id);
      children.set(parent, ids);
    }
  }
  for (const id of selected) {
    for (const child of children.get(id) ?? []) selected.add(child);
  }
  return contentBounds(elements.filter((el) => selected.has(el.id)));
}

function threads(comments: CanonicalBoardComment[]): FeedbackEnvelope["comments"] {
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
    private readonly agents: Agents,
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

  private history<T>(board: string, projection: string) {
    this.boards.getBoard(board);
    return this.db
      .query<T, [string, number]>(`SELECT ${projection}
      FROM feedback_deliveries WHERE board_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(board, historyLimit);
  }

  list(board: string) {
    return this.history<FeedbackDelivery>(board, fields);
  }

  listWithSelection(board: string) {
    const selection = `json_object(
      'boardRevision', json_extract(envelope_json, '$.boardRevision'),
      'selectedIds', json_extract(envelope_json, '$.selectedIds'),
      'selectionBounds', json_extract(envelope_json, '$.selectionBounds')
    ) AS selectionJson`;
    return this.history<FeedbackDelivery & { selectionJson: string }>(
      board,
      `${fields}, ${selection}`,
    ).map(({ selectionJson, ...delivery }) => ({
      ...delivery,
      ...feedbackDeliverySelection.parse(JSON.parse(selectionJson)),
    }));
  }

  private prune(board: string) {
    const completed = `SELECT rowid FROM feedback_deliveries
      WHERE board_id = ? AND status IN ('delivered', 'failed')`;
    const olderThan = "ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?";
    this.db.run(
      `DELETE FROM feedback_deliveries WHERE idempotency_key IS NULL AND rowid IN (
        ${completed} ${olderThan}
      )`,
      [board, historyLimit],
    );
    this.db.run(
      `DELETE FROM feedback_deliveries WHERE rowid IN (
        ${completed} AND idempotency_key IS NOT NULL ${olderThan}
      )`,
      [board, keyedReceiptLimit],
    );
    this.db.run(
      `UPDATE feedback_deliveries SET envelope_json = '', screenshot_sha256 = NULL
      WHERE idempotency_key IS NOT NULL AND envelope_json <> '' AND rowid IN (
        ${completed} ${olderThan}
      )`,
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
    const screenshot = pngSha256 ? this.assets.screenshot(pngSha256).asset : undefined;
    const screenshotScope = pngSha256 ? (input.screenshotScope ?? "board") : "none";
    const bounds = selectedBounds(scene.elements, input.selectedIds);
    const bound = scene.agentId ? this.agents.get(scene.agentId) : null;
    return {
      schemaVersion: 1,
      deliveryId,
      createdAt: Date.now(),
      boardId: scene.id,
      boardName: scene.name,
      boardUrl: this.publicUrl(`boards/${scene.id}`),
      boardRevision: scene.revision,
      agent: bound ? { id: bound.id, name: bound.name, ref: bound.ref } : null,
      note: input.note,
      selectedIds: input.selectedIds,
      selectionBounds: bounds && {
        ...bounds,
        ...(screenshotScope === "selection" && {
          pixelWidth: input.pixelWidth ?? screenshot?.width,
          pixelHeight: input.pixelHeight ?? screenshot?.height,
          padding: input.padding,
        }),
      },
      ...summarize(scene),
      comments: threads(this.comments.list(scene.id)),
      referenceFrames: summarizeReferenceFrames(scene.elements),
      pngSha256,
      screenshotScope,
      screenshotUrl: pngSha256 ? this.publicUrl(`api/assets/${pngSha256}`) : null,
    };
  }

  create(boardId: string, input: FeedbackInput) {
    return this.db.transaction(() => {
      if (input.idempotencyKey !== undefined) {
        const receipt = this.db
          .query<FeedbackDelivery, [string, string]>(`
            SELECT ${fields} FROM feedback_deliveries WHERE board_id = ? AND idempotency_key = ?
          `)
          .get(boardId, input.idempotencyKey);
        if (receipt) return { receipt };
      }
      const board = this.boards.getBoard(boardId);
      if (input.expectedAgentId !== undefined && board.agentId !== input.expectedAgentId) {
        throw new HttpError(409, "Board agent has changed", { currentAgentId: board.agentId });
      }
      const scene = this.boards.read(board);
      if (input.expectedRevision !== undefined && input.expectedRevision !== scene.revision) {
        throw new HttpError(409, "Board revision has changed", { currentRevision: scene.revision });
      }
      const target = this.target(input.targetId ?? board.feedbackTargetId);
      const id = crypto.randomUUID();
      const envelope = this.envelope(scene, input, id);
      this.db.run(
        `INSERT INTO feedback_deliveries (
        id, board_id, target_id, status, attempts, envelope_json, screenshot_sha256,
        created_at, updated_at, idempotency_key
      ) VALUES (?, ?, ?, 'pending', 1, ?, ?, ?, ?, ?)`,
        [
          id,
          boardId,
          target.id,
          JSON.stringify(envelope),
          envelope.pngSha256,
          envelope.createdAt,
          envelope.createdAt,
          input.idempotencyKey ?? null,
        ],
      );
      return { stored: this.get(boardId, id) };
    })();
  }

  retry(boardId: string, id: string, input: z.output<typeof retryFeedback>) {
    return this.db.transaction(() => {
      const board = this.boards.getBoard(boardId);
      if (input.expectedAgentId !== undefined && board.agentId !== input.expectedAgentId) {
        throw new HttpError(409, "Board agent has changed", { currentAgentId: board.agentId });
      }
      const delivery = this.get(boardId, id);
      if (delivery.envelopeJson === "") throw new HttpError(404, "Feedback delivery not found");
      if (delivery.status !== "failed")
        throw new HttpError(409, "Only failed deliveries can be retried");
      const { secret } = this.target(delivery.targetId);
      this.db.run(
        `UPDATE feedback_deliveries SET status = 'pending', attempts = attempts + 1,
        http_status = NULL, last_error = NULL, updated_at = ? WHERE id = ?`,
        [Date.now(), id],
      );
      return {
        ...this.get(boardId, id),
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
