import { expect, test } from "bun:test";
import type { AgentSession, BoardMetadata } from "@whiteboard/shared";
import { agentMonogram, boardWork, monogram } from "../src/agents";
import type { Pin } from "../src/comments";
import { type Dispatch, canRetry } from "../src/dispatch";
import { withAgent } from "../src/workspace";

test("a monogram is two letters and a stable color", () => {
  const text = (kind: string) => monogram(kind)?.text;
  expect(text("planner")).toBe("Pl");
  expect(text("REVIEWER-2")).toBe("Re");
  expect(text("  (x) ")).toBe("X");
  expect(text("7b")).toBe("7b");
  expect(text("e\u0301lan")).toBe("Él");
  expect(text("– –")).toBeUndefined();
  expect(text("")).toBeUndefined();
  expect(monogram(" Planner")?.hue === monogram("planner")?.hue).toBe(true);
  const kinds = ["planner", "reviewer", "illustrator", "researcher", "builder", "tester"];
  expect(new Set(kinds.map((kind) => monogram(kind)?.hue)).size).toBeGreaterThan(2);
});

test("an agent without a usable kind gets the letters of its name", () => {
  expect(agentMonogram({ kind: "planner", name: "Ada" })?.text).toBe("Pl");
  expect(agentMonogram({ kind: null, name: "Ada" })?.text).toBe("Ad");
  expect(agentMonogram({ kind: "–", name: "Ada" })?.text).toBe("Ad");
});

const task = (id: string, status: Pin["status"], changes: Partial<Pin> = {}) => ({
  id,
  status,
  kind: "ai_task" as Pin["kind"],
  replies: [],
  ...changes,
});
const delivered: Dispatch = { state: "delivered", error: "", deliveryId: "ok" };
const failed: Dispatch = { state: "failed", error: "HTTP 503", deliveryId: "lost" };
const none = new Set<string>();

test("the board is idle without open tasks, and notes don't count", () => {
  expect(boardWork([], {}, none, null)).toBeUndefined();
  const pins = [task("a", "done"), task("b", "failed"), task("c", "open", { kind: "note" })];
  expect(
    boardWork(pins, { a: failed, b: failed, c: failed }, none, null, "handoff"),
  ).toBeUndefined();
});

test("open tasks are counted, and one that is being worked on comes first", () => {
  const pins = [task("a", "open"), task("b", "open"), task("c", "done")];
  expect(boardWork(pins, {}, none, null)).toEqual({ type: "queued", count: 2 });
  expect(boardWork([...pins, task("d", "working")], { a: failed }, none, null)).toEqual({
    type: "working",
  });
});

test("only a failure of the latest delivery means that the agent wasn't reached", () => {
  const reply = { id: "reply" } as Pin["replies"][number];
  const pins = [task("a", "open"), task("b", "open", { replies: [reply] })];
  const unreached = (id: string, dispatch: Dispatch = failed) => ({
    type: "unreached" as const,
    id,
    dispatch,
  });
  const queued = { type: "queued" as const, count: 2 };
  expect(boardWork(pins, { a: delivered, b: failed }, none, null)).toEqual(unreached("b"));
  expect(boardWork(pins, { b: failed, a: delivered }, none, null)).toEqual(queued);
  expect(boardWork(pins, { b: delivered, reply: failed }, none, null)).toEqual(unreached("reply"));
  for (const state of ["unsent", "unconfirmed"] as const) {
    const payload = { note: "", selectedIds: [], screenshotScope: "none" as const };
    const dispatch: Dispatch = { state, error: "Offline", payload };
    expect(boardWork(pins, { a: dispatch }, none, null)).toEqual(unreached("a", dispatch));
  }
  // Another attempt is on its way.
  expect(boardWork(pins, { a: failed }, new Set(["a"]), null)).toEqual(queued);
  // Other boards and earlier agents don't matter.
  expect(boardWork(pins, { other: failed, "old-agent": failed }, none, null, "agent")).toEqual(
    queued,
  );
  // A handoff counts like a delivery, for better or worse.
  expect(boardWork(pins, { a: failed, agent: delivered }, none, null, "agent")).toEqual(queued);
  expect(boardWork(pins, { a: delivered, agent: failed }, none, null, "agent")).toEqual(
    unreached("agent"),
  );
});

test("a failure for an earlier agent isn't one of the current agent", () => {
  const pins = [task("a", "open")];
  const payload = { note: "", selectedIds: [], screenshotScope: "none" as const };
  const failures: Dispatch[] = [
    { ...failed, agentId: "planner" },
    { state: "unsent", error: "Offline", payload, agentId: "planner" },
    { state: "unconfirmed", error: "Offline", payload, agentId: "planner" },
  ];
  for (const dispatch of failures) {
    expect(boardWork(pins, { a: dispatch }, none, "planner")).toEqual({
      type: "unreached",
      id: "a",
      dispatch,
    });
    expect(canRetry(dispatch, "planner")).toBe(true);
    // Another agent, no agent, and a board that isn't loaded yet.
    for (const agentId of ["reviewer", null, undefined]) {
      expect(boardWork(pins, { a: dispatch }, none, agentId)).toEqual({ type: "queued", count: 1 });
      expect(canRetry(dispatch, agentId)).toBe(false);
    }
  }
  // Without a value, the board had no agent.
  for (const dispatch of [failed, { ...failed, agentId: null }]) {
    expect(boardWork(pins, { a: dispatch }, none, null)?.type).toBe("unreached");
    expect(boardWork(pins, { a: dispatch }, none, "planner")?.type).toBe("queued");
    expect([canRetry(dispatch, null), canRetry(dispatch, "planner")]).toEqual([true, false]);
  }
  expect(canRetry({ ...delivered, agentId: "planner" }, "planner")).toBe(false);
  expect(canRetry(undefined, null)).toBe(false);
  // A later delivery to an earlier agent doesn't hide a failure of the current one.
  const mixed = {
    a: { ...failed, agentId: "reviewer" },
    reply: { ...delivered, agentId: "planner" },
  };
  const replied = [task("a", "open", { replies: [{ id: "reply" } as Pin["replies"][number]] })];
  expect(boardWork(replied, mixed, none, "reviewer")).toMatchObject({ type: "unreached", id: "a" });
});

test("a live event changes one board and the known agents", () => {
  const session = (id: string, updatedAt: number, name = id): AgentSession => ({
    ...{ id, name, updatedAt, createdAt: 1 },
    ...{ group: null, kind: null, link: null, ref: null, targetId: null },
  });
  const board = (id: string, agentId: string | null) => ({ id, agentId }) as BoardMetadata;
  const boards = [board("a", "planner"), board("b", "planner")];
  const planner = session("planner", 2);
  const workspace = { boards, visible: boards.slice(0, 1), agents: [planner] };
  const event = { type: "board:agent" as const, boardId: "a" };

  const reviewer = session("reviewer", 3);
  const attached = withAgent(workspace, { ...event, agentId: "reviewer", agent: reviewer });
  expect(attached.boards.map(({ agentId }) => agentId)).toEqual(["reviewer", "planner"]);
  expect(attached.visible.map(({ agentId }) => agentId)).toEqual(["reviewer"]);
  expect(attached.agents).toEqual([reviewer, planner]);

  const renamed = session("planner", 4, "Plans");
  const updated = withAgent(attached, { ...event, agentId: "planner", agent: renamed });
  expect(updated.agents).toEqual([renamed, reviewer]);
  // An event can be older than the list that was loaded meanwhile.
  const late = withAgent(updated, { ...event, agentId: "planner", agent: planner });
  expect(late.agents).toEqual([renamed, reviewer]);

  const detached = withAgent(updated, { ...event, agentId: null, agent: null });
  expect(detached.boards.map(({ agentId }) => agentId)).toEqual([null, "planner"]);
  expect(detached.agents).toEqual(updated.agents);
  expect(workspace.boards).toBe(boards);
});
