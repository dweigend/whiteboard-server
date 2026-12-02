import type { Database } from "bun:sqlite";
import type {
  BoardSummary,
  CanonicalBoardComment,
  CommentAnchor,
  LiveElement,
  commentFilters,
  createComment,
  patchComment,
} from "@whiteboard/shared";
import type { z } from "zod";
import { HttpError } from "./errors";

type CommentRow = Omit<CanonicalBoardComment, "anchor" | "resolved" | "orphaned"> & {
  anchorType: CommentAnchor["type"];
  elementId: string | null;
  x: number | null;
  y: number | null;
  resolved: number;
  orphaned: number;
};
const fields = `id, board_id AS boardId, thread_id AS threadId, anchor_type AS anchorType,
  anchor_element_id AS elementId, anchor_x AS x, anchor_y AS y, orphaned, author, body,
  resolved, resolved_at AS resolvedAt, kind, status, snapshot_sha256 AS snapshotSha256,
  created_at AS createdAt, updated_at AS updatedAt`;

function canonical(row: CommentRow): CanonicalBoardComment {
  const { anchorType, elementId, x, y, resolved, orphaned, ...comment } = row;
  let anchor: CommentAnchor;
  switch (anchorType) {
    case "element":
      if (elementId === null || x === null || y === null) throw new Error("Missing element anchor");
      anchor = { type: anchorType, elementId, x, y };
      break;
    case "point":
      if (x === null || y === null) throw new Error("Missing point anchor");
      anchor = { type: anchorType, x, y };
      break;
    case "board":
      anchor = { type: anchorType };
      break;
  }
  return { ...comment, anchor, resolved: resolved === 1, orphaned: orphaned === 1 };
}

export class Comments {
  constructor(private readonly db: Database) {}

  list(board: string, filters: z.output<typeof commentFilters> = {}) {
    return this.db
      .query<
        CommentRow,
        {
          $board: string;
          $resolved: number | null;
          $kind: CanonicalBoardComment["kind"] | null;
          $status: CanonicalBoardComment["status"] | null;
        }
      >(`
        SELECT ${fields} FROM board_comments WHERE board_id = $board
          AND ($resolved IS NULL OR resolved = $resolved)
          AND ($kind IS NULL OR kind = $kind)
          AND ($status IS NULL OR status = $status)
        ORDER BY created_at, rowid
      `)
      .all({
        $board: board,
        $resolved: filters.resolved === undefined ? null : Number(filters.resolved),
        $kind: filters.kind ?? null,
        $status: filters.status ?? null,
      })
      .map(canonical);
  }

  counts(board: string): Pick<BoardSummary, "commentCounts" | "aiTasks"> {
    const row = this.db
      .query<
        {
          open: number;
          resolved: number;
          aiOpen: number;
          working: number;
          done: number;
          failed: number;
        },
        [string]
      >(`
      SELECT count(*) FILTER (WHERE resolved = 0) AS open,
        count(*) FILTER (WHERE resolved = 1) AS resolved,
        count(*) FILTER (WHERE kind = 'ai_task' AND status = 'open') AS aiOpen,
        count(*) FILTER (WHERE kind = 'ai_task' AND status = 'working') AS working,
        count(*) FILTER (WHERE kind = 'ai_task' AND status = 'done') AS done,
        count(*) FILTER (WHERE kind = 'ai_task' AND status = 'failed') AS failed
      FROM board_comments WHERE board_id = ?
    `)
      .get(board);
    if (!row) throw new Error("Missing comment counts");
    const { open, resolved, aiOpen, working, done, failed } = row;
    return { commentCounts: { open, resolved }, aiTasks: { open: aiOpen, working, done, failed } };
  }

  private validateSnapshot(sha256?: string | null) {
    if (sha256 == null) return;
    const asset = this.db
      .query<{ mime: string }, [string]>("SELECT mime FROM assets WHERE sha256 = ?")
      .get(sha256);
    if (!asset || !["image/png", "image/jpeg", "image/webp"].includes(asset.mime)) {
      throw new HttpError(400, "Snapshot must reference an uploaded PNG, JPEG, or WebP");
    }
  }

  private get(board: string, id: string) {
    const row = this.db
      .query<CommentRow, [string, string]>(
        `SELECT ${fields} FROM board_comments WHERE board_id = ? AND id = ?`,
      )
      .get(board, id);
    if (!row) throw new HttpError(404, "Comment not found");
    return canonical(row);
  }

  create(board: string, input: z.output<typeof createComment>) {
    return this.db.transaction(() => {
      const { idempotencyKey, parentId, reopen } = input;
      if (idempotencyKey !== undefined) {
        const existing = this.db
          .query<CommentRow, [string, string]>(
            `SELECT ${fields} FROM board_comments WHERE board_id = ? AND idempotency_key = ?`,
          )
          .get(board, idempotencyKey);
        if (existing) return { comment: canonical(existing), created: false, reopened: null };
      }

      const id = crypto.randomUUID();
      const parent = parentId === undefined ? undefined : this.get(board, parentId);
      if (parent && input.threadId !== undefined && parent.threadId !== input.threadId)
        throw new HttpError(400, "Parent does not belong to the requested thread");
      const replyToThread = parent?.threadId ?? input.threadId;
      const threadId = replyToThread ?? id;
      let anchor: CommentAnchor = { type: "board" };
      const { kind, snapshotSha256 = null } = input;
      let inheritedResolution: number | null = null;
      let orphaned = false;
      const shouldReopen = Boolean(
        reopen && parent && (parent.status === "done" || parent.status === "failed"),
      );
      if (replyToThread !== undefined) {
        const row = this.db
          .query<CommentRow, [string, string]>(
            `SELECT ${fields} FROM board_comments WHERE board_id = ? AND thread_id = ?
            ORDER BY created_at, rowid LIMIT 1`,
          )
          .get(board, threadId);
        if (!row) throw new HttpError(404, "Comment thread not found");
        ({ anchor, orphaned } = canonical(row));
        if (kind === "note" && !shouldReopen) inheritedResolution = row.resolvedAt;
      } else if (input.anchor?.type === "element") {
        const row = this.db
          .query<{ payload: string }, [string, string]>(
            "SELECT payload FROM board_elements WHERE board_id = ? AND id = ?",
          )
          .get(board, input.anchor.elementId);
        if (!row) throw new HttpError(400, "Anchor element does not exist on this board");
        const { x = 0, y = 0 } = JSON.parse(row.payload) as LiveElement;
        anchor = { ...input.anchor, x, y };
      } else if (input.anchor) {
        anchor = input.anchor;
      }
      const now = Date.now();
      const status = input.status ?? (inheritedResolution === null ? "open" : "done");
      const resolvedAt = status === "done" ? (inheritedResolution ?? now) : null;
      this.validateSnapshot(snapshotSha256);
      this.db.run(
        `INSERT INTO board_comments (
        id, board_id, thread_id, anchor_type, anchor_element_id, anchor_x, anchor_y, orphaned,
        author, body, resolved, created_at, updated_at, kind, status, snapshot_sha256, resolved_at,
        idempotency_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          board,
          threadId,
          anchor.type,
          anchor.type === "element" ? anchor.elementId : null,
          anchor.type === "board" ? null : anchor.x,
          anchor.type === "board" ? null : anchor.y,
          Number(orphaned),
          input.author,
          input.body,
          Number(status === "done"),
          now,
          now,
          kind,
          status,
          snapshotSha256,
          resolvedAt,
          idempotencyKey ?? null,
        ],
      );
      let reopened = null;
      if (shouldReopen && parent) {
        this.db.run(
          `UPDATE board_comments SET status = 'open', resolved = 0, resolved_at = NULL,
            updated_at = ?, snapshot_sha256 = COALESCE(?, snapshot_sha256)
           WHERE board_id = ? AND id = ?`,
          [now, snapshotSha256, board, parent.id],
        );
        reopened = this.get(board, parent.id);
      }
      return { comment: this.get(board, id), created: true, reopened };
    })();
  }

  patch(board: string, id: string, input: z.output<typeof patchComment>) {
    return this.db.transaction(() => {
      const old = this.get(board, id);
      if (input.expectedStatus !== undefined && old.status !== input.expectedStatus) {
        throw new HttpError(409, "Comment status has changed", { currentStatus: old.status });
      }
      const now = Date.now();
      this.validateSnapshot(input.snapshotSha256);
      const legacyStatus =
        input.status === undefined && input.resolved !== undefined
          ? input.resolved
            ? "done"
            : "open"
          : undefined;
      const status = input.status ?? legacyStatus ?? old.status;
      const previousResolution = legacyStatus === "done" ? null : old.resolvedAt;
      const resolvedAt = status === "done" ? (previousResolution ?? now) : null;
      this.db.run(
        `
        UPDATE board_comments SET body = ?, kind = ?, snapshot_sha256 = ?,
          status = ?, resolved = ?, resolved_at = ?, updated_at = ? WHERE id = ?
      `,
        [
          input.body ?? old.body,
          input.kind ?? old.kind,
          input.snapshotSha256 === undefined ? old.snapshotSha256 : input.snapshotSha256,
          status,
          Number(status === "done"),
          resolvedAt,
          now,
          id,
        ],
      );
      const related =
        legacyStatus === undefined
          ? []
          : this.db
              .query<
                CommentRow,
                [string, number, number | null, number, string, string, string, string]
              >(`
                UPDATE board_comments SET status = ?, resolved = ?,
                  resolved_at = ?,
                  updated_at = ?
                WHERE board_id = ? AND thread_id = ? AND status <> ? AND id <> ?
                RETURNING ${fields}
              `)
              .all(
                legacyStatus,
                Number(legacyStatus === "done"),
                resolvedAt,
                now,
                board,
                old.threadId,
                legacyStatus,
                id,
              )
              .map(canonical);
      const comment = this.get(board, id);
      return { comment, updated: [comment, ...related] };
    })();
  }

  remove(board: string, id: string) {
    return this.db.transaction(() => {
      const comment = this.get(board, id);
      this.db.run("DELETE FROM board_comments WHERE id = ?", [id]);
      return comment;
    })();
  }

  restoreAnchor(board: string, elementId: string) {
    return this.db
      .query<CommentRow, [number, string, string]>(`
      UPDATE board_comments SET orphaned = 0, updated_at = ?
      WHERE board_id = ? AND anchor_element_id = ? AND orphaned = 1 RETURNING ${fields}
    `)
      .all(Date.now(), board, elementId)
      .map(canonical);
  }

  orphan(board: string, element: LiveElement) {
    return this.db
      .query<CommentRow, [number | null, number | null, number, string, string]>(`
      UPDATE board_comments SET orphaned = 1, anchor_x = COALESCE(?, anchor_x),
      anchor_y = COALESCE(?, anchor_y), updated_at = ?
      WHERE board_id = ? AND anchor_element_id = ? AND orphaned = 0 RETURNING ${fields}
    `)
      .all(element.x ?? null, element.y ?? null, Date.now(), board, element.id)
      .map(canonical);
  }
}
