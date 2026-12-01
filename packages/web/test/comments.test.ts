import { expect, test } from "bun:test";
import type { BoardComment, CommentEvent } from "@whiteboard/shared";
import { CommentFeed, groupThreads } from "../src/comments";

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

test("threads are numbered by creation and listed newest first", () => {
  const threads = groupThreads([
    comment("reply", { threadId: "a", createdAt: 3 }),
    comment("b", { createdAt: 2 }),
    comment("a", { createdAt: 1 }),
  ]);
  expect(threads.map(({ threadId, number }) => [threadId, number])).toEqual([
    ["b", 2],
    ["a", 1],
  ]);
  expect(threads[1]?.comments.map(({ id }) => id)).toEqual(["a", "reply"]);
});
