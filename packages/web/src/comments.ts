import type { BoardComment, CommentEvent } from "@whiteboard/shared";

export type TaskStatus = "open" | "working" | "done" | "failed";

/** One thread. Its main comment holds the prompt and the status, and the others are replies. */
export type Pin = Pick<BoardComment, "id" | "threadId" | "anchor" | "orphaned" | "body"> & {
  kind: "ai_task" | "note";
  status: TaskStatus;
  snapshotSha256: string | null;
  createdAt: number;
  replies: BoardComment[];
};

/** Marks what the operator writes. Agents that don't give a name become "Operator" too. */
export const OPERATOR = "Operator (canvas)";

export const isOperator = ({ author }: Pick<BoardComment, "author">) =>
  author.startsWith("Operator (");

export const authorName = (comment: Pick<BoardComment, "author">) =>
  isOperator(comment) ? "You" : comment.author === "Operator" ? "Agent" : comment.author;

export const isPending = ({ kind, status }: Pick<Pin, "kind" | "status">) =>
  kind === "ai_task" && (status === "open" || status === "working");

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

/** Groups comments into pins, newest pin first and oldest reply first. */
export function groupPins(comments: readonly BoardComment[]): Pin[] {
  const threads = new Map<string, BoardComment[]>();
  for (const comment of [...comments].sort((a, b) => a.createdAt - b.createdAt)) {
    const thread = threads.get(comment.threadId);
    if (thread) thread.push(comment);
    else threads.set(comment.threadId, [comment]);
  }
  const pins: Pin[] = [];
  for (const thread of threads.values()) {
    // A thread can outlive its first comment. Any task in it still needs a visible status.
    const main = thread.find(({ kind }) => kind === "ai_task") ?? thread[0];
    if (!main) continue;
    const { id, threadId, anchor, orphaned, body, resolved, createdAt } = main;
    pins.push({
      id,
      threadId,
      anchor,
      orphaned,
      body,
      createdAt,
      kind: main.kind ?? "note",
      status: main.status ?? (resolved ? "done" : "open"),
      snapshotSha256: main.snapshotSha256 ?? null,
      replies: thread.filter((comment) => comment !== main),
    });
  }
  return pins.reverse();
}

/** Tasks in the order in which agents get to them, then what is left to read. */
export function queueOrder(pins: readonly Pin[]): Pin[] {
  const rank = ({ kind, status }: Pin) =>
    status === "done" ? 4 : kind === "note" ? 3 : ["working", "open", "failed"].indexOf(status);
  return [...pins].sort((a, b) => {
    const order = rank(a) - rank(b);
    if (order) return order;
    return a.status === "done" ? b.createdAt - a.createdAt : a.createdAt - b.createdAt;
  });
}
