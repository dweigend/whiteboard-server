import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { type BoardComment, createComment, sendFeedback } from "@whiteboard/shared";
import type { Editor } from "../src/canvas";
import type { Pin } from "../src/comments";
import type { Dispatch } from "../src/dispatch";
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
const { boardWork } = await import("../src/agents");
const { followUp, forgetReply, handOff, outbox, saveTask, submitTask } = await import(
  "../src/outbox"
);
const { dispatches, dispatchTask, handoffKey, saveDispatch, sending } = await import(
  "../src/dispatch"
);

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
  agents: [],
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
            agentId: "reviewer",
            archivedAt: null,
            revision: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
      }
      if (target === "/api/agents") return Response.json([]);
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
  expect(deliveryCall?.body?.expectedAgentId).toBe("reviewer");
  expect(dispatches.get()[comment.id]?.agentId).toBe("reviewer");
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

test("a new agent is told once about the open tasks, at its own target and without a key", async () => {
  const target = (id: string) => ({ id, name: id, format: "json" as const });
  const agent = {
    ...{ id: "reviewer", name: "Reviewer", group: null, kind: null, link: null, ref: null },
    ...{ targetId: "second", createdAt: 1, updatedAt: 1 },
  };
  const handover: TaskContext = {
    ...context,
    // Still the board from before the switch.
    board: { feedbackTargetId: "first", agentId: "planner" } as TaskContext["board"],
    targets: [target("first"), target("second")],
    agents: [],
    editor: { sync: { flush: async () => true } } as unknown as Editor,
  };
  const deliveries: Record<string, unknown>[] = [];
  let status = "failed";
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("/api/boards/board/feedback");
      deliveries.push(JSON.parse(String(init?.body)));
      const [boardId, deliveryId] = ["board", `delivery-${deliveries.length}`];
      return Response.json({
        ...{ deliveryId, boardId, targetId: "second", status, attempts: 1, httpStatus: 503 },
        ...{ lastError: null, pngSha256: null, createdAt: 1, updatedAt: 1 },
      });
    },
    { preconnect: browserFetch.preconnect },
  );
  dispatches.set({});
  const key = handoffKey("board", agent.id);

  for (const idle of [[], [pin({ status: "working" }), pin({ kind: "note" })]]) {
    await handOff(handover, agent, idle);
  }
  expect(deliveries).toEqual([]);

  const tasks = [pin(), pin({ id: "done", status: "done" })];
  await handOff(handover, agent, tasks);
  expect(deliveries).toHaveLength(1);
  expect(sendFeedback.safeParse(deliveries[0]).success).toBe(true);
  expect(deliveries[0]?.targetId).toBe("second");
  expect(deliveries[0]?.expectedAgentId).toBe("reviewer");
  expect(deliveries[0]).not.toHaveProperty("idempotencyKey");
  expect(deliveries[0]?.note).toContain("1 open task:\n- task: Draw a cache\n");
  expect(dispatches.get()[key]).toMatchObject({ state: "failed", agentId: "reviewer" });

  // The same agent can take over again, and its new result replaces the old one.
  status = "delivered";
  await handOff(handover, agent, tasks);
  expect(dispatches.get()[key]).toMatchObject({ state: "delivered", deliveryId: "delivery-2" });

  // A failure without a receipt isn't hidden by the earlier receipt.
  globalThis.fetch = Object.assign(() => Promise.reject(new TypeError("Failed to fetch")), {
    preconnect: browserFetch.preconnect,
  });
  await handOff(handover, agent, tasks);
  expect(dispatches.get()[key]?.state).toBe("unconfirmed");
});

/** A board with one target. Each delivery gets the next response. */
function handoverTo(id: string, flush: () => Promise<unknown>) {
  const agent = {
    ...{ id, name: id, group: null, kind: null, link: null, ref: null },
    ...{ targetId: null, createdAt: 1, updatedAt: 1 },
  };
  const handover: TaskContext = {
    ...context,
    board: { feedbackTargetId: null, agentId: "planner" } as TaskContext["board"],
    targets: [{ id: "only", name: "Only", format: "json" }],
    editor: {
      api: { getSceneElements: () => [] },
      sync: { flush, unsaved: false, revision: 1, stores: () => true },
    } as unknown as Editor,
  };
  return { agent, handover, key: handoffKey("board", id) };
}
function deliver(respond: (body: Record<string, unknown>) => Response | Promise<Response>) {
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).endsWith("/feedback")) return Response.json(comment, { status: 201 });
      return respond(JSON.parse(String(init?.body)));
    },
    { preconnect: browserFetch.preconnect },
  );
}
const receipt = (status: string) =>
  Response.json({
    ...{ deliveryId: "new", boardId: "board", targetId: "only", status, attempts: 1 },
    ...{ httpStatus: 200, lastError: null, pngSha256: null, createdAt: 1, updatedAt: 1 },
  });
const agentChanged = () =>
  Response.json({ error: "Board agent has changed", currentAgentId: "other" }, { status: 409 });

test("a handoff is on its way before the board is saved, and hides earlier failures", async () => {
  const flushed = Promise.withResolvers<void>();
  const { agent, handover, key } = handoverTo("reviewer", () => flushed.promise);
  const failed: Dispatch = { state: "failed", error: "503", deliveryId: "x", agentId: "reviewer" };
  dispatches.set({ [key]: failed, task: failed });
  const tasks = [pin()];
  const work = () => boardWork(tasks, dispatches.get(), sending.get(), "reviewer", key)?.type;
  expect(work()).toBe("unreached");

  const seen: (string | undefined)[] = [];
  const unsubscribe = [dispatches, sending].map((store) =>
    store.subscribe(() => seen.push(work())),
  );
  deliver(() => receipt("delivered"));
  const done = handOff(handover, agent, tasks);
  expect(sending.get().has(key)).toBe(true);
  // It can be sent again if the page closes now.
  expect(dispatches.get()[key]).toMatchObject({ state: "unsent", agentId: "reviewer" });
  expect(work()).toBe("queued");
  seen.length = 0;
  flushed.resolve();
  await done;
  for (const stop of unsubscribe) stop();
  expect(new Set(seen)).toEqual(new Set(["queued"]));
  expect(sending.get().size).toBe(0);
});

test("only a delivered handoff clears the earlier failures of its tasks", async () => {
  const { agent, handover, key } = handoverTo("reviewer", async () => {
    // This one is newer than the handoff.
    saveDispatch("later", failed);
  });
  const failed: Dispatch = { state: "failed", error: "503", deliveryId: "x", agentId: "planner" };
  const payload = { note: "", selectedIds: [], screenshotScope: "none" as const };
  const replies = ["reply", "later"].map((id) => ({ id }) as Pin["replies"][number]);
  const tasks = [pin({ replies }), pin({ id: "ok" }), pin({ id: "closed", status: "done" })];
  const earlier: Record<string, Dispatch> = {
    task: failed,
    reply: { state: "unconfirmed", error: "Offline", payload, agentId: "reviewer" },
    ok: { state: "delivered", error: "", deliveryId: "ok" },
    closed: failed,
    elsewhere: failed,
  };
  for (const response of [() => receipt("failed"), agentChanged]) {
    dispatches.set(earlier);
    deliver(response);
    await handOff(handover, agent, tasks);
    expect(dispatches.get()).toMatchObject(earlier);
  }
  dispatches.set(earlier);
  deliver(() => receipt("delivered"));
  await handOff(handover, agent, tasks);
  expect(Object.keys(dispatches.get()).sort()).toEqual(
    ["closed", "elsewhere", "later", "ok", key].sort(),
  );
});

test("a handoff that another switch superseded leaves nothing behind", async () => {
  const { agent, handover, key } = handoverTo("reviewer", async () => true);
  const reported: unknown[] = [];
  const bodies: Record<string, unknown>[] = [];
  dispatches.set({});
  deliver((body) => {
    bodies.push(body);
    return agentChanged();
  });
  const report = (error: unknown) => String(reported.push(error));
  await handOff({ ...handover, report }, agent, [pin()]);
  expect(bodies.map(({ expectedAgentId }) => expectedAgentId)).toEqual(["reviewer"]);
  expect([dispatches.get(), reported]).toEqual([{}, []]);

  // Back at this agent before the server refuses the first handoff, so it must be told again.
  const refused = Promise.withResolvers<Response>();
  bodies.length = 0;
  deliver((body) => (bodies.push(body) === 1 ? refused.promise : receipt("delivered")));
  const first = handOff(handover, agent, [pin()]);
  await handOff(handover, agent, [pin({ body: "Draw a queue" })]);
  refused.resolve(agentChanged());
  await first;
  expect(bodies).toHaveLength(2);
  expect(bodies[1]?.note).toContain("Draw a queue");
  expect(dispatches.get()[key]?.state).toBe("delivered");

  // An accepted one isn't repeated.
  bodies.length = 0;
  deliver((body) => {
    bodies.push(body);
    return receipt("delivered");
  });
  await Promise.all([1, 2].map(() => handOff(handover, agent, [pin()])));
  expect(bodies).toHaveLength(1);
});

test("a task looks up its route after saving the comment and reroutes once on conflict", async () => {
  const { handover } = handoverTo("planner", async () => true);
  const target = (id: string) => ({ id, name: id, format: "json" as const });
  const targets = ["planner-hook", "reviewer-hook", "other-hook"].map(target);
  const board = {
    ...handover.board,
    id: "board",
    slug: "board",
    projectId: "project",
    name: "Board",
    description: "",
    feedbackTargetId: "planner-hook",
    agentId: "planner",
    archivedAt: null,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  const draft = {
    id: "draft",
    boardId: board.id,
    body: "Make it larger",
    target: { type: "board" as const },
    error: "",
    captured: Promise.resolve(undefined),
  };

  for (const secondConflict of [false, true]) {
    const calls: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    const reported: unknown[] = [];
    let binding = { agentId: board.agentId, feedbackTargetId: board.feedbackTargetId };
    dispatches.set({});
    globalThis.fetch = Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const path = String(url);
        calls.push(path);
        if (path === "/api/boards/board/comments") {
          binding = { agentId: "reviewer", feedbackTargetId: "reviewer-hook" };
          return Response.json(comment, { status: 201 });
        }
        if (path === "/api/feedback-targets") return Response.json(targets);
        if (path === "/api/boards?includeArchived=true")
          return Response.json([{ ...board, ...binding }]);
        if (path === "/api/agents") return Response.json([]);
        if (path === "/api/boards/board/feedback") {
          bodies.push(JSON.parse(String(init?.body)));
          binding = { agentId: "other", feedbackTargetId: "other-hook" };
          return bodies.length === 1 || secondConflict ? agentChanged() : receipt("delivered");
        }
        throw new Error(`Unexpected URL: ${path}`);
      },
      { preconnect: browserFetch.preconnect },
    );
    await saveTask(
      {
        ...handover,
        board,
        targets,
        report: (error) => String(reported.push(error)),
      },
      draft,
    );
    expect(calls).toEqual([
      "/api/boards/board/comments",
      "/api/boards?includeArchived=true",
      "/api/agents",
      "/api/boards/board/feedback",
      "/api/feedback-targets",
      "/api/boards?includeArchived=true",
      "/api/agents",
      "/api/boards/board/feedback",
    ]);
    expect(bodies.map((body) => sendFeedback.parse(body))).toMatchObject([
      { expectedAgentId: "reviewer", targetId: "reviewer-hook", idempotencyKey: "task-saved" },
      { expectedAgentId: "other", targetId: "other-hook", idempotencyKey: "task-saved" },
    ]);
    expect(reported).toEqual([]);
    const saved = dispatches.get()[comment.id];
    if (secondConflict) expect(saved).toBeUndefined();
    else expect(saved).toMatchObject({ state: "delivered", agentId: "other" });
  }
});
