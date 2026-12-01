import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { type BoardComment, createComment } from "@whiteboard/shared";
import type { Editor } from "../src/canvas";
import type { Pin } from "../src/comments";
import type { TaskContext } from "../src/outbox";
import { message } from "../src/ui";

// Excalidraw needs a browser. An empty board has no screenshots, so nothing here uses it.
mock.module("@excalidraw/excalidraw", () => ({
  CaptureUpdateAction: {},
  convertToExcalidrawElements: () => [],
  elementsOverlappingBBox: () => [],
  exportToBlob: () => Promise.reject(new Error("Not available")),
  getCommonBounds: () => [0, 0, 0, 0],
  newElementWith: (el: unknown) => el,
}));
const { followUp, forgetReply, outbox, saveTask, submitTask } = await import("../src/outbox");
const { dispatches, dispatchTask } = await import("../src/dispatch");

const browserFetch = globalThis.fetch;
type Sent = { method: string | undefined; url: string; body: Record<string, unknown> };
let sent: Sent[] = [];
/** How many requests the server handles without its response arriving. */
let lost = 0;

const comment: BoardComment = {
  id: "saved",
  boardId: "board",
  threadId: "thread",
  anchor: { type: "board" },
  orphaned: false,
  author: "Operator (canvas)",
  body: "Saved",
  resolved: false,
  createdAt: 1,
  updatedAt: 1,
};
const pin = (changes: Partial<Pin> = {}): Pin => ({
  id: "task",
  threadId: "thread",
  anchor: { type: "board" },
  orphaned: false,
  body: "Draw a cache",
  kind: "ai_task",
  status: "open",
  snapshotSha256: null,
  createdAt: 1,
  replies: [],
  ...changes,
});
const created: BoardComment[] = [];
const context: TaskContext = {
  boardId: "board",
  board: undefined,
  targets: [],
  editor: { api: { getSceneElements: () => [] } } as unknown as Editor,
  report: message,
  onCreated: (entry) => created.push(entry),
};
const keys = () => sent.map(({ body }) => body.idempotencyKey);

beforeEach(() => {
  sent = [];
  lost = 0;
  created.length = 0;
  outbox.set([]);
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ method: init?.method, url: String(url), body: JSON.parse(String(init?.body)) });
      if (lost-- > 0) throw new TypeError("Failed to fetch");
      return Response.json(comment, { status: 201 });
    },
    { preconnect: browserFetch.preconnect },
  );
});
afterEach(() => {
  forgetReply(pin());
  globalThis.fetch = browserFetch;
});

test("a new task keeps its key when it is sent again after a lost response", async () => {
  lost = 1;
  submitTask(context, "Draw a cache", { type: "board" });
  while (!outbox.get()[0]?.error) await Bun.sleep(1);
  const [draft] = outbox.get();
  if (!draft) throw new Error("Missing draft");
  await saveTask(context, draft);

  expect(keys()).toEqual([draft.id, draft.id]);
  const [first, second] = sent.map(({ body }) => body);
  expect(second).toEqual(first ?? {});
  expect(createComment.safeParse(sent[0]?.body).success).toBe(true);
  expect(outbox.get()).toEqual([]);
  expect(created.map(({ id }) => id)).toEqual([comment.id]);
});

test("a follow-up to a finished task reopens it in the same request", async () => {
  for (const status of ["done", "failed"] as const) {
    sent = [];
    await followUp(context, pin({ status }), "Make it larger");
    expect(sent).toEqual([
      {
        method: "POST",
        url: "/api/boards/board/comments",
        body: {
          author: "Operator (canvas)",
          body: "Make it larger",
          parentId: "task",
          idempotencyKey: expect.any(String),
          reopen: true,
        },
      },
    ]);
    expect(createComment.safeParse(sent[0]?.body).success).toBe(true);
  }
});

test("a follow-up sends reopen for every ai_task (server checks status) and never for notes", async () => {
  await followUp(context, pin({ status: "open" }), "Also this");
  await followUp(context, pin({ status: "working" }), "Also this");
  await followUp(context, pin({ kind: "note", status: "done" }), "Thanks");
  expect(sent).toHaveLength(3);
  expect(sent[0]?.body.reopen).toBe(true);
  expect(sent[1]?.body.reopen).toBe(true);
  expect(sent[2]?.body).not.toHaveProperty("reopen");
});

test("dispatch resolves the board's assigned target when board metadata has not loaded yet", async () => {
  const calls: { url: string; body?: Record<string, unknown> }[] = [];
  const sync = { flush: async () => true, unsaved: false, revision: 1, stores: () => true };
  const targetContext: TaskContext = {
    ...context,
    board: undefined,
    targets: undefined,
    editor: { api: { getSceneElements: () => [] }, sync } as unknown as Editor,
  };
  let failLookup = true;
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const parsed = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined;
      calls.push({ url: target, body: parsed });
      if (target === "/api/boards/board/comments") return Response.json(comment, { status: 201 });
      if (target === "/api/feedback-targets") {
        return Response.json([
          { id: "first", name: "First", format: "json" },
          { id: "second", name: "Second", format: "json" },
        ]);
      }
      if (target.startsWith("/api/boards?")) {
        if (failLookup) throw new TypeError("Failed to fetch");
        return Response.json([
          {
            id: "board",
            slug: "board",
            projectId: "p1",
            name: "Board",
            description: "",
            feedbackTargetId: "second",
            archivedAt: null,
            revision: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
      }
      if (target === "/api/boards/board/feedback") {
        return Response.json({
          deliveryId: "del-2",
          boardId: "board",
          targetId: String(parsed?.targetId ?? ""),
          status: "delivered",
          attempts: 1,
          httpStatus: 200,
          lastError: null,
          pngSha256: null,
          createdAt: 1,
          updatedAt: 1,
        });
      }
      throw new Error(`Unexpected URL: ${target}`);
    },
    { preconnect: browserFetch.preconnect },
  );

  dispatches.set({});
  submitTask(targetContext, "Route carefully", { type: "board" });
  while (!dispatches.get()[comment.id]) await Bun.sleep(1);
  const retained = dispatches.get()[comment.id];
  if (!retained) throw new Error("Missing retained dispatch");
  expect(retained.state).toBe("unsent");
  expect(calls.some(({ url }) => url === "/api/boards/board/feedback")).toBe(false);

  failLookup = false;
  await dispatchTask("board", comment.id, retained, message);
  const deliveryCall = calls.find(({ url }) => url === "/api/boards/board/feedback");
  expect(deliveryCall?.body?.targetId).toBe("second");
  expect(dispatches.get()[comment.id]?.state).toBe("delivered");
});

test("a follow-up keeps its key until it is saved, changed or cleared", async () => {
  const send = (body: string) => followUp(context, pin({ status: "done" }), body);
  lost = 1;
  await expect(send("Try again")).rejects.toThrow("The server can't be reached");
  await send("Try again");
  // The first one is saved, so the same text is a new follow-up.
  lost = 1;
  await expect(send("Try again")).rejects.toThrow();
  lost = 1;
  await expect(send("Try again, please")).rejects.toThrow();
  forgetReply(pin());
  await send("Try again, please");

  const [first, retry, ...others] = keys();
  expect(retry).toBe(first);
  expect(new Set([first, ...others]).size).toBe(4);
});
