import type { BoardComment, CommentEvent } from "@whiteboard/shared";

export type Thread = Pick<BoardComment, "threadId" | "anchor" | "orphaned" | "resolved"> & {
  /** Position in creation order. Canvas pins and the panel share this number. */
  number: number;
  comments: BoardComment[];
};

/**
 * Combines snapshots with live events. Events that arrive while a snapshot is
 * loading are replayed on top of it, because the snapshot may predate them.
 */
export class CommentFeed {
  private comments = new Map<string, BoardComment>();
  private readonly deleted = new Set<string>();
  private buffer?: CommentEvent[];
  private turn = 0;

  constructor(
    private readonly load: () => Promise<BoardComment[]>,
    private readonly publish: (comments: BoardComment[]) => void,
  ) {}

  async refresh() {
    const turn = ++this.turn;
    const buffer: CommentEvent[] = [];
    this.buffer = buffer;
    try {
      const snapshot = await this.load();
      if (turn !== this.turn) return;
      this.comments = new Map(
        snapshot.filter(({ id }) => !this.deleted.has(id)).map((entry) => [entry.id, entry]),
      );
      for (const event of buffer) this.apply(event);
      this.publish([...this.comments.values()]);
    } finally {
      if (turn === this.turn) this.buffer = undefined;
    }
  }

  receive(event: CommentEvent) {
    this.buffer?.push(event);
    this.apply(event);
    this.publish([...this.comments.values()]);
  }

  private apply({ type, comment }: CommentEvent) {
    if (type === "comment:deleted") {
      this.deleted.add(comment.id);
      this.comments.delete(comment.id);
      return;
    }
    if (this.deleted.has(comment.id)) return;
    const current = this.comments.get(comment.id);
    // A known comment is never older than its creation, even with the same timestamp.
    if (current && (type === "comment:created" || current.updatedAt > comment.updatedAt)) return;
    this.comments.set(comment.id, comment);
  }
}

/** Groups comments by thread, newest thread first and oldest comment first. */
export function groupThreads(comments: readonly BoardComment[]): Thread[] {
  const threads = new Map<string, Thread>();
  for (const comment of [...comments].sort((a, b) => a.createdAt - b.createdAt)) {
    const { threadId, anchor, orphaned, resolved } = comment;
    const thread = threads.get(threadId);
    if (thread) {
      thread.comments.push(comment);
    } else {
      const number = threads.size + 1;
      threads.set(threadId, { threadId, anchor, orphaned, resolved, number, comments: [comment] });
    }
  }
  return [...threads.values()].reverse();
}
