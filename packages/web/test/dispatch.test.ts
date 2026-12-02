import { afterEach, beforeEach, expect, test } from "bun:test";
import { sendFeedback } from "@whiteboard/shared";
import type { FeedbackInput } from "../src/api";
import {
  type Dispatch,
  PROMPT_LIMIT,
  dispatchTask,
  dispatches,
  handoffNote,
  isFor,
  jsonTarget,
  readDispatches,
  refreshDispatch,
  removeDispatch,
  resolveRoute,
  saveDispatch,
  sending,
  taskKey,
  taskNote,
} from "../src/dispatch";
import { message } from "../src/ui";

const payload = (id: string, changes: Partial<FeedbackInput> = {}): FeedbackInput => ({
  targetId: "agent",
  note: "Add a cache",
  selectedIds: ["box"],
  screenshotScope: "none",
  idempotencyKey: taskKey(id),
  ...changes,
});
const unsent = (id: string): Dispatch => ({ state: "unsent", error: "", payload: payload(id) });
const receipt = (changes: object = {}) => ({
  deliveryId: "delivery",
  boardId: "board",
  targetId: "agent",
  status: "delivered",
  attempts: 1,
  httpStatus: 200,
  lastError: null,
  pngSha256: null,
  createdAt: 1,
  updatedAt: 1,
  ...changes,
});

const browserStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const browserFetch = globalThis.fetch;
const items = new Map<string, string>();
function setStorage(value: unknown) {
  Object.defineProperty(globalThis, "localStorage", { value, configurable: true });
}
/** Answers each request with the next response, or fails it like a lost connection. */
function respond(...responses: ([status: number, body: unknown] | undefined)[]) {
  const requests: { url: string; body: unknown }[] = [];
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(url),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const next = responses.shift();
      if (!next) throw new TypeError("Failed to fetch");
      return Response.json(next[1], { status: next[0] });
    },
    { preconnect: browserFetch.preconnect },
  );
  return requests;
}

beforeEach(() => {
  items.clear();
  dispatches.set({});
  setStorage({
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
  });
});
afterEach(() => {
  globalThis.fetch = browserFetch;
  if (browserStorage) Object.defineProperty(globalThis, "localStorage", browserStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("only JSON targets start agents, and the board's target comes first", () => {
  const target = (id: string, format: "json" | "multipart") => ({ id, name: id, format });
  const targets = [target("form", "multipart"), target("a", "json"), target("b", "json")];
  expect(jsonTarget({ feedbackTargetId: "b" }, targets)?.id).toBe("b");
  expect(jsonTarget({ feedbackTargetId: "form" }, targets)?.id).toBe("a");
  expect(jsonTarget(undefined, targets)?.id).toBe("a");
  expect(jsonTarget(undefined, targets.slice(0, 1))).toBeUndefined();
  expect(jsonTarget(undefined, [])).toBeUndefined();

  // The agent's own target comes before both, if it can start an agent.
  const board = { feedbackTargetId: "a" };
  expect(jsonTarget(board, targets, { targetId: "b" })?.id).toBe("b");
  for (const targetId of ["form", "removed", null]) {
    expect(jsonTarget({ feedbackTargetId: "b" }, targets, { targetId })?.id).toBe("b");
  }
});

test("the target of an agent that isn't known yet is loaded", async () => {
  const json = ["a", "b"].map((id) => ({ id, name: id, format: "json" as const }));
  const board = { feedbackTargetId: "a", agentId: "reviewer" };
  const reviewer = { id: "reviewer", name: "Reviewer", targetId: "b", createdAt: 1, updatedAt: 1 };
  const requests = respond([200, [reviewer]], [200, []]);
  expect((await resolveRoute("board", board, json, []))?.targetId).toBe("b");
  expect((await resolveRoute("board", board, json, undefined))?.targetId).toBe("a");
  expect(requests.map(({ url }) => url)).toEqual(["/api/agents", "/api/agents"]);
  // Nothing to load without an agent or without a choice.
  const unbound = { ...board, agentId: null };
  expect((await resolveRoute("board", unbound, json, undefined))?.targetId).toBe("a");
  expect((await resolveRoute("board", board, json.slice(1), undefined))?.targetId).toBe("b");
  expect(requests).toHaveLength(2);
});

test("a handoff lists a limited number of shortened tasks", () => {
  const tasks = Array.from({ length: 25 }, (_, index) => ({
    id: `${index}`.padStart(128, "x"),
    body: `${"🖍".repeat(130)}\nEnd`,
  }));
  const note = sendFeedback.parse({ note: handoffNote(tasks) }).note;
  expect(note).toContain("25 open tasks:\n");
  expect(note).toContain(`- ${tasks[19]?.id}: ${"🖍".repeat(120)}…\n- and 5 more\n`);
  expect(note).not.toContain("End");
  expect(note).not.toContain(tasks[20]?.id ?? "");
});

test("the longest prompt and its instructions fit into a note", () => {
  const pin = { id: crypto.randomUUID(), threadId: crypto.randomUUID() };
  const note = taskNote("x".repeat(PROMPT_LIMIT), pin);
  expect(sendFeedback.parse({ note }).note).toContain(`Reply in comment thread ${pin.threadId}.`);
  expect(note).toContain(pin.id);
});

test("each task has one valid idempotency key", () => {
  const id = crypto.randomUUID();
  expect(sendFeedback.parse({ idempotencyKey: taskKey(id) }).idempotencyKey).toBe(`task-${id}`);
});

test("a delivered task keeps its receipt", async () => {
  const requests = respond([200, receipt()]);
  const sent = dispatchTask("board", "a", unsent("a"), message);
  expect([...sending.get()]).toEqual(["a"]);
  // A second attempt while the first one is on its way does nothing.
  await dispatchTask("board", "a", unsent("a"), message);
  await sent;
  expect(requests).toEqual([{ url: "/api/boards/board/feedback", body: payload("a") }]);
  expect(sending.get().size).toBe(0);
  expect(readDispatches()).toEqual({
    a: { state: "delivered", error: "", deliveryId: "delivery" },
  });
});

test("a board that changed meanwhile loses only the position of the screenshot", async () => {
  const pngSha256 = "a".repeat(64);
  const position = { expectedRevision: 4, pixelWidth: 400, pixelHeight: 300, padding: 24 };
  const image = payload("a", { screenshotScope: "selection", pngSha256 });
  const requests = respond([409, { error: "Board revision has changed" }], [200, receipt()]);
  await dispatchTask(
    "board",
    "a",
    { state: "unsent", error: "", payload: { ...image, ...position } },
    message,
  );
  expect(requests.map(({ body }) => body)).toEqual([{ ...image, ...position }, image]);
  expect(sendFeedback.safeParse(image).success).toBe(true);
  expect(dispatches.get().a?.state).toBe("delivered");
});

test("a message for an earlier agent is dropped without a failure", async () => {
  const changed = { error: "Board agent has changed", currentAgentId: null };
  const reported: unknown[] = [];
  const report = (error: unknown) => String(reported.push(error));
  const guarded = payload("a", { expectedAgentId: "planner", expectedRevision: 4 });
  const dispatch: Dispatch = {
    ...{ state: "unsent", error: "", payload: guarded },
    agentId: "planner",
  };
  let requests = respond([409, changed]);
  await dispatchTask("board", "a", dispatch, report);
  // Leaving out the revision wouldn't help.
  expect(requests.map(({ body }) => body)).toEqual([guarded]);
  expect([dispatches.get(), readDispatches(), reported]).toEqual([{}, {}, []]);
  expect(sending.get().size).toBe(0);

  // The agent still has to match after the board has changed.
  requests = respond([409, { error: "Changed", currentRevision: 5 }], [409, changed]);
  await dispatchTask("board", "a", dispatch, report);
  expect(requests.map(({ body }) => (body as FeedbackInput).expectedAgentId)).toEqual([
    "planner",
    "planner",
  ]);
  expect([dispatches.get(), readDispatches(), reported]).toEqual([{}, {}, []]);

  // Another tab got a receipt meanwhile.
  const receiptOnly: Dispatch = { state: "delivered", error: "", deliveryId: "delivery" };
  respond([409, changed]);
  const refused = dispatchTask("board", "a", dispatch, report);
  saveDispatch("a", receiptOnly);
  await refused;
  expect(readDispatches()).toEqual({ a: receiptOnly });
});

test("a dispatch keeps its agent, and one without a known agent finds it", async () => {
  respond([502, receipt({ status: "failed" })], [200, receipt()]);
  await dispatchTask("board", "a", { ...unsent("a"), agentId: "planner" }, message);
  const failed = readDispatches().a;
  expect(failed).toMatchObject({ state: "failed", agentId: "planner" });
  if (!failed) throw new Error("Missing dispatch");
  await dispatchTask("board", "a", failed, message);
  expect(readDispatches().a).toMatchObject({ state: "delivered", agentId: "planner" });
  respond();
  await dispatchTask("board", "b", { ...unsent("b"), agentId: "planner" }, message);
  expect(readDispatches().b).toMatchObject({ state: "unconfirmed", agentId: "planner" });

  const { targetId, ...unresolved } = payload("c");
  const requests = respond([200, receipt()]);
  await dispatchTask(
    "board",
    "c",
    { state: "unsent", error: "", payload: unresolved },
    message,
    { feedbackTargetId: null, agentId: "reviewer" },
    [{ id: "agent", name: "Agent", format: "json" }],
  );
  expect(requests[0]?.body).toEqual({ ...unresolved, targetId, expectedAgentId: "reviewer" });
  expect(sendFeedback.safeParse(requests[0]?.body).success).toBe(true);
  expect(readDispatches().c).toMatchObject({ state: "delivered", agentId: "reviewer" });
});

test("a lost response stays unconfirmed until the same key has a receipt", async () => {
  const requests = respond(undefined, [400, { error: "Unknown target" }], [200, receipt()]);
  for (const error of ["The server can't be reached. Check your connection.", "Unknown target"]) {
    await dispatchTask("board", "a", dispatches.get().a ?? unsent("a"), message);
    expect(dispatches.get().a).toEqual({ state: "unconfirmed", error, payload: payload("a") });
  }
  await dispatchTask("board", "a", dispatches.get().a ?? unsent("a"), message);
  expect(dispatches.get().a?.state).toBe("delivered");
  expect(requests.map(({ body }) => (body as FeedbackInput).idempotencyKey)).toEqual(
    Array(3).fill("task-a"),
  );

  respond([400, { error: "Unknown target" }]);
  await dispatchTask("board", "b", unsent("b"), message);
  expect(dispatches.get().b?.state).toBe("unsent");
});

test("a failed delivery is retried and follows what other tabs do", async () => {
  respond([502, receipt({ status: "failed", lastError: "HTTP 503" })]);
  await dispatchTask("board", "a", unsent("a"), message);
  const failed = dispatches.get().a;
  expect(failed).toEqual({ state: "failed", error: "HTTP 503", deliveryId: "delivery" });
  if (!failed) throw new Error("Missing dispatch");

  // Another tab retried it first, so the server refuses this retry.
  const requests = respond(
    [409, { error: "Only failed deliveries can be retried" }],
    [200, [receipt()]],
  );
  await dispatchTask("board", "a", failed, message);
  expect(requests.map(({ url }) => url)).toEqual([
    "/api/boards/board/feedback/delivery/retry",
    "/api/boards/board/feedback",
  ]);
  expect(dispatches.get().a).toEqual({ state: "delivered", error: "", deliveryId: "delivery" });

  const none = respond();
  await refreshDispatch("board", "unknown");
  expect(none).toEqual([]);
});

test("a retry drops a stale receipt without reporting an error", async () => {
  const report = () => {
    throw new Error("Binding conflicts should be silent");
  };
  for (const agentId of ["planner", null]) {
    const failed: Dispatch = { state: "failed", error: "503", deliveryId: "delivery", agentId };
    saveDispatch("a", failed);
    const requests = respond([
      409,
      { error: "Board agent has changed", currentAgentId: "reviewer" },
    ]);
    await dispatchTask("board", "a", failed, report);
    expect(requests).toEqual([
      { url: "/api/boards/board/feedback/delivery/retry", body: { expectedAgentId: agentId } },
    ]);
    expect(readDispatches()).toEqual({});
    expect(dispatches.get()).toEqual({});
  }
});

test("a payload with an unknown binding can be retried for any agent", () => {
  for (const binding of ["reviewer", null, undefined]) {
    expect(isFor(unsent("a"), binding)).toBe(true);
  }
  expect(isFor({ ...unsent("a"), agentId: null }, "reviewer")).toBe(false);
  expect(isFor({ state: "failed", error: "", deliveryId: "delivery" }, "reviewer")).toBe(false);
});

test("writes do not restore dispatches another tab removed", () => {
  saveDispatch("a", unsent("a"));
  saveDispatch("b", unsent("b"));
  const stale = dispatches.get();
  removeDispatch("a");
  dispatches.set(stale);
  saveDispatch("c", unsent("c"));
  expect(readDispatches()).toEqual({ b: unsent("b"), c: unsent("c") });

  const stillStale = dispatches.get();
  removeDispatch("b");
  dispatches.set(stillStale);
  removeDispatch("c");
  expect(readDispatches()).toEqual({});
  expect(dispatches.get()).toEqual({});
});

test("a receipt wins over a failure that another tab reports later", () => {
  saveDispatch("a", { state: "delivered", error: "", deliveryId: "delivery" });
  saveDispatch("a", unsent("a"));
  expect(readDispatches().a?.state).toBe("delivered");
});

test("dispatches are bounded and survive damaged or blocked storage", () => {
  for (let index = 0; index < 201; index++) saveDispatch(`task-${index}`, unsent("x"));
  expect(Object.keys(readDispatches())).toHaveLength(200);
  expect(readDispatches()["task-0"]).toBeUndefined();

  const [key = ""] = items.keys();
  const damaged = {
    ok: unsent("ok"),
    unbound: { ...unsent("a"), agentId: null },
    bound: { ...unsent("a"), agentId: "planner" },
    agent: { ...unsent("a"), agentId: 7 },
    agentName: { ...unsent("a"), agentId: "not valid" },
    text: "x",
    empty: null,
    state: { ...unsent("a"), state: "sent" },
    payload: { state: "unsent", error: "", payload: { idempotencyKey: "not valid" } },
    receipt: { state: "failed", error: "" },
  };
  items.set(key, JSON.stringify(damaged));
  expect(Object.keys(readDispatches())).toEqual(["ok", "unbound", "bound"]);
  for (const value of ["null", "{"]) {
    items.set(key, value);
    expect(readDispatches()).toEqual({});
  }

  const blocked = () => {
    throw new Error("blocked");
  };
  setStorage({ getItem: blocked, setItem: blocked });
  expect(() => saveDispatch("a", unsent("a"))).not.toThrow();
  expect(dispatches.get().a).toEqual(unsent("a"));
});
