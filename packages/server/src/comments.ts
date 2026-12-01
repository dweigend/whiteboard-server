import type { Database } from "bun:sqlite";
import type {
  BoardComment,
  CommentAnchor,
  LiveElement,
  createComment,
  patchComment,
} from "@whiteboard/shared";
import type { z } from "zod";
import { HttpError } from "./errors";

type CommentRow = Omit<BoardComment, "anchor" | "resolved" | "orphaned"> & {
  anchorType: CommentAnchor["type"];
  elementId: string | null;
  x: number | null;
  y: number | null;
  resolved: number;
  orphaned: number;
};
const fields = `id, board_id AS boardId, thread_id AS threadId, anchor_type AS anchorType,
  anchor_element_id AS elementId, anchor_x AS x, anchor_y AS y, orphaned, author, body,
  resolved, created_at AS createdAt, updated_at AS updatedAt`;

function canonical(row: CommentRow): BoardComment {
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

  list(board: string, resolved?: boolean) {
    const flag = resolved === undefined ? null : Number(resolved);
    return this.db
      .query<CommentRow, [string, number | null, number | null]>(`
      SELECT ${fields} FROM board_comments WHERE board_id = ? AND (? IS NULL OR resolved = ?)
      ORDER BY created_at, rowid
    `)
      .all(board, flag, flag)
      .map(canonical);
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
      const id = crypto.randomUUID();
      const threadId = input.threadId ?? id;
      let anchor: CommentAnchor = { type: "board" };
      let resolved = false;
      let orphaned = false;
      if (input.threadId) {
        const row = this.db
          .query<CommentRow, [string, string]>(
            `SELECT ${fields} FROM board_comments WHERE board_id = ? AND thread_id = ? LIMIT 1`,
          )
          .get(board, threadId);
        if (!row) throw new HttpError(404, "Comment thread not found");
        ({ anchor, resolved, orphaned } = canonical(row));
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
      this.db.run("INSERT INTO board_comments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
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
        Number(resolved),
        now,
        now,
      ]);
      return this.get(board, id);
    })();
  }

  patch(board: string, id: string, input: z.output<typeof patchComment>) {
    return this.db.transaction(() => {
      const old = this.get(board, id);
      const now = Date.now();
      if (input.body !== undefined) {
        this.db.run("UPDATE board_comments SET body = ?, updated_at = ? WHERE id = ?", [
          input.body,
          now,
          id,
        ]);
      }
      const updated =
        input.resolved === undefined || input.resolved === old.resolved
          ? []
          : this.db
              .query<CommentRow, [number, number, string, string]>(`
          UPDATE board_comments SET resolved = ?, updated_at = ?
          WHERE board_id = ? AND thread_id = ? RETURNING ${fields}
        `)
              .all(Number(input.resolved), now, board, old.threadId)
              .map(canonical);
      const comment = updated.find((entry) => entry.id === id) ?? this.get(board, id);
      return { comment, updated: updated.length ? updated : [comment] };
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
