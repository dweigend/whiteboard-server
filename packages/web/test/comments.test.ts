import { expect, test } from "bun:test";
import type { BoardComment, CommentEvent } from "@whiteboard/shared";
import {
  CommentFeed,
  OPERATOR,
  authorName,
  groupPins,
  isPending,
  queueOrder,
} from "../src/comments";

function comment(id: string, changes: Partial<BoardComment> = {}): BoardComment {
  return {
    id,
    boardId: "board",
    threadId: id,
    anchor: { type: "board" },
    orphaned: false,
    author: "Operator",
    body: id,
    resolved: false,
    createdAt: 1,
    updatedAt: 1,
    ...changes,
  };
}
const event = (type: CommentEvent["type"], entry: BoardComment): CommentEvent => ({
  type,
  boardId: "board",
  comment: entry,
});

function setup() {
  const loads: ReturnType<typeof Promise.withResolvers<BoardComment[]>>[] = [];
  let published: BoardComment[] = [];
  const feed = new CommentFeed(
    () => {
      const load = Promise.withResolvers<BoardComment[]>();
      loads.push(load);
      return load.promise;
    },
    (comments) => {
      published = comments;
    },
  );
  return { feed, loads, ids: () => published.map(({ id }) => id), published: () => published };
}

test("events that arrive during a load survive an older snapshot", async () => {
  const { feed, loads, ids, published } = setup();
  const refresh = feed.refresh();
  feed.receive(event("comment:created", comment("new")));
  feed.receive(event("comment:updated", comment("kept", { resolved: true, updatedAt: 3 })));
  feed.receive(event("comment:deleted", comment("gone")));
  loads[0]?.resolve([comment("kept"), comment("gone")]);
  await refresh;
  expect(ids()).toEqual(["kept", "new"]);
  expect(published()[0]?.resolved).toBe(true);
});

test("late responses cannot restore deleted or older comments", () => {
  const { feed, ids, published } = setup();
  feed.receive(event("comment:created", comment("a", { body: "current", updatedAt: 5 })));
  feed.receive(event("comment:updated", comment("a", { body: "stale", updatedAt: 4 })));
  expect(published()[0]?.body).toBe("current");
  feed.receive(event("comment:deleted", comment("a")));
  feed.receive(event("comment:created", comment("a", { updatedAt: 9 })));
  expect(ids()).toEqual([]);
});

test("a created event cannot replace a comment that is already known", async () => {
  const { feed, loads, published } = setup();
  feed.receive(event("comment:updated", comment("a", { resolved: true })));
  feed.receive(event("comment:created", comment("a")));
  expect(published()[0]?.resolved).toBe(true);

  const refresh = feed.refresh();
  feed.receive(event("comment:created", comment("b")));
  loads[0]?.resolve([comment("a", { resolved: true }), comment("b", { orphaned: true })]);
  await refresh;
  expect(published().map(({ resolved, orphaned }) => [resolved, orphaned])).toEqual([
    [true, false],
    [false, true],
  ]);
});

test("only the latest load is published, and a failed load can be retried", async () => {
  const { feed, loads, ids } = setup();
  const first = feed.refresh();
  const second = feed.refresh();
  loads[1]?.resolve([comment("second")]);
  await second;
  loads[0]?.resolve([comment("first")]);
  await first;
  expect(ids()).toEqual(["second"]);

  const failed = feed.refresh();
  loads[2]?.reject(new Error("offline"));
  await expect(failed).rejects.toThrow("offline");
  const retried = feed.refresh();
  loads[3]?.resolve([comment("third")]);
  await retried;
  expect(ids()).toEqual(["third"]);
});

test("each thread becomes one pin, newest first, with its replies in order", () => {
  const pins = groupPins([
    comment("second reply", { threadId: "a", createdAt: 5 }),
    comment("reply", { threadId: "a", createdAt: 3 }),
    comment("b", { createdAt: 2, resolved: true }),
    comment("a", { createdAt: 1, kind: "ai_task", status: "working", snapshotSha256: "hash" }),
  ]);
  expect(pins.map(({ id, kind, status }) => [id, kind, status])).toEqual([
    ["b", "note", "done"],
    ["a", "ai_task", "working"],
  ]);
  expect(pins[1]?.snapshotSha256).toBe("hash");
  expect(pins[1]?.replies.map(({ id }) => id)).toEqual(["reply", "second reply"]);
});

test("a task keeps its status when the first comment of its thread is not the task", () => {
  const [pin] = groupPins([
    comment("a", { createdAt: 1 }),
    comment("task", { threadId: "a", createdAt: 2, kind: "ai_task", status: "failed" }),
  ]);
  expect([pin?.id, pin?.threadId, pin?.status]).toEqual(["task", "a", "failed"]);
  expect(pin?.replies.map(({ id }) => id)).toEqual(["a"]);
  // The first comment was deleted, but its replies remain.
  expect(groupPins([comment("reply", { threadId: "gone" })])[0]?.threadId).toBe("gone");
});

test("the queue lists tasks as agents get to them, then notes and finished work", () => {
  const pins = groupPins([
    comment("old done", { createdAt: 1, kind: "ai_task", status: "done", resolved: true }),
    comment("first", { createdAt: 2, kind: "ai_task", status: "open" }),
    comment("note", { createdAt: 3 }),
    comment("failed", { createdAt: 4, kind: "ai_task", status: "failed" }),
    comment("second", { createdAt: 5, kind: "ai_task", status: "open" }),
    comment("active", { createdAt: 6, kind: "ai_task", status: "working" }),
    comment("new done", { createdAt: 7, kind: "ai_task", status: "done", resolved: true }),
  ]);
  expect(queueOrder(pins).map(({ id }) => id)).toEqual([
    "active",
    "first",
    "second",
    "failed",
    "note",
    "new done",
    "old done",
  ]);
  expect(pins.filter(isPending).map(({ id }) => id)).toEqual(["active", "second", "first"]);
});

test("agents never look like the operator", () => {
  expect(authorName({ author: OPERATOR })).toBe("You");
  // Earlier versions marked what the operator wrote in the same way.
  expect(authorName({ author: "Operator (agent chat)" })).toBe("You");
  expect(authorName({ author: "Drawing agent" })).toBe("Drawing agent");
  expect(authorName({ author: "Operator" })).toBe("Agent");
});
