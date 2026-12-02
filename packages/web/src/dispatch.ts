import {
  type AgentSession,
  type BoardMetadata,
  type FeedbackTarget,
  id as idSchema,
  sendFeedback as schema,
} from "@whiteboard/shared";
import { useEffect } from "react";
import {
  AgentChangedError,
  type FeedbackInput,
  listAgents,
  listBoards,
  listDeliveries,
  listTargets,
  retryFeedback,
  sendFeedback,
} from "./api";
import type { Pin } from "./comments";
import { Store } from "./store";
import { RequestError } from "./sync";

/** Leaves room in the 8,192 character note for the instructions that follow the prompt. */
export const PROMPT_LIMIT = 7900;

export type PendingFeedbackInput = Omit<FeedbackInput, "targetId"> & { targetId?: string };

/**
 * The webhook of one task. Without a receipt, the stored payload can be sent again.
 * The server links a payload to its first delivery through the idempotency key.
 */
export type Dispatch = {
  /** The agent of the board when this was created. An omitted value means the binding was unknown. */
  agentId?: string | null;
} & (
  | { state: "unsent" | "unconfirmed"; error: string; payload: PendingFeedbackInput }
  | { state: "pending" | "delivered" | "failed"; error: string; deliveryId: string }
);

export const needsRetry = (dispatch: Dispatch | undefined) =>
  dispatch?.state === "failed" || dispatch?.state === "unsent" || dispatch?.state === "unconfirmed";

/** A payload with an unknown binding can still be routed on retry. */
export const isFor = (dispatch: Dispatch, agentId: string | null | undefined) =>
  ("payload" in dispatch && dispatch.agentId === undefined) ||
  (dispatch.agentId ?? null) === agentId;

/** A failure only matters while the board still has the agent that wasn't reached. */
export const canRetry = (
  dispatch: Dispatch | undefined,
  agentId: string | null | undefined,
): dispatch is Dispatch =>
  dispatch !== undefined && needsRetry(dispatch) && isFor(dispatch, agentId);

/** What decides where a webhook goes. */
export type BoardRoute = Pick<BoardMetadata, "feedbackTargetId" | "agentId">;

/**
 * Agents that work through MCP need no target. The webhook only tells one to start.
 * The agent's own target comes first, then the board's.
 */
export function jsonTarget(
  board: Pick<BoardMetadata, "feedbackTargetId"> | undefined,
  targets: readonly FeedbackTarget[],
  agent?: Pick<AgentSession, "targetId">,
) {
  const json = targets.filter(({ format }) => format === "json");
  const assigned = (target: string | null | undefined) => json.find(({ id }) => id === target);
  return assigned(agent?.targetId) ?? assigned(board?.feedbackTargetId) ?? json[0];
}

/** Resolves the agent of a board and its JSON target, and loads what it needs for that. */
export async function resolveRoute(
  boardId: string,
  board: BoardRoute | undefined,
  targets: readonly FeedbackTarget[] | undefined,
  agents: readonly AgentSession[] | undefined,
) {
  const available = targets ?? (await listTargets());
  const json = available.filter(({ format }) => format === "json");
  if (!json.length) return undefined;
  let resolvedBoard = board;
  if (!resolvedBoard) {
    resolvedBoard = (await listBoards(true)).find(({ id }) => id === boardId);
    if (!resolvedBoard) throw new Error("Board settings could not be loaded.");
  }
  const { agentId } = resolvedBoard;
  const bound = (list: readonly AgentSession[] = []) => list.find(({ id }) => id === agentId);
  // The agent only matters if there is a choice.
  const agent =
    agentId && json.length > 1 ? (bound(agents) ?? bound(await listAgents())) : undefined;
  const target = jsonTarget(resolvedBoard, json, agent);
  return target && { targetId: target.id, agentId };
}

/** The envelope holds every thread, so the note says which one belongs to this task. */
export const taskNote = (prompt: string, pin: { id: string; threadId: string }) =>
  `${prompt}\n\nReply in comment thread ${pin.threadId}. Set the status of comment ${pin.id} and use that ID as the origin of new elements.`;

/** More tasks than this would hide the instructions. The envelope holds all of them. */
const HANDOFF_LIMIT = 20;

/** Tells a new agent about the tasks that were waiting for the one before. */
export function handoffNote(tasks: readonly Pick<Pin, "id" | "body">[]) {
  const listed = tasks.slice(0, HANDOFF_LIMIT).map(({ id, body }) => {
    const letters = [...body.replace(/\s+/g, " ").trim()];
    return `- ${id}: ${letters.slice(0, 120).join("")}${letters.length > 120 ? "…" : ""}`;
  });
  if (tasks.length > listed.length) listed.push(`- and ${tasks.length - listed.length} more`);
  const count = tasks.length === 1 ? "1 open task" : `${tasks.length} open tasks`;
  return `This board was handed over to you with ${count}:\n${listed.join("\n")}\n\nClaim each task before you start. Reply in its comment thread, set the status of its comment, and use that comment's ID as the origin of new elements.`;
}

/** Every agent has its own, so a late result for an earlier agent can't hide the current one. */
export const handoffKey = (boardId: string, agentId: string) => `handoff-${boardId}-${agentId}`;

/** Stays the same for every attempt, so the server sends each task only once. */
export const taskKey = (commentId: string) => `task-${commentId}`;

const storageKey = "whiteboard:task-dispatches";
const storedLimit = 200;

function isPendingPayload(value: unknown): value is PendingFeedbackInput {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.targetId === undefined) {
    return schema.safeParse({ ...candidate, targetId: "pending" }).success;
  }
  return schema.safeParse(value).success;
}

function isDispatch(value: unknown): value is Dispatch {
  const { state, error, payload, deliveryId, agentId } = (value ?? {}) as Record<string, unknown>;
  if (typeof error !== "string") return false;
  if (!idSchema.nullish().safeParse(agentId).success) return false;
  return state === "unsent" || state === "unconfirmed"
    ? isPendingPayload(payload)
    : (state === "pending" || state === "delivered" || state === "failed") &&
        typeof deliveryId === "string";
}

export function removeDispatch(commentId: string) {
  const { [commentId]: _removed, ...rest } = readDispatches(dispatches.get());
  dispatches.set(rest);
  try {
    localStorage.setItem(storageKey, JSON.stringify(rest));
  } catch {
    // Storage can be blocked.
  }
}

/** Deliveries don't name their comment, so this browser remembers which one it sent. */
export function readDispatches(fallback: Record<string, Dispatch> = {}): Record<string, Dispatch> {
  let raw: string | null;
  try {
    raw = localStorage.getItem(storageKey);
  } catch {
    return fallback;
  }
  try {
    const stored: unknown = JSON.parse(raw ?? "{}");
    return Object.fromEntries(
      Object.entries(stored as object).filter((entry): entry is [string, Dispatch] =>
        isDispatch(entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

export const dispatches = new Store<Record<string, Dispatch>>(readDispatches());

export function saveDispatch(commentId: string, next: Dispatch) {
  // Other tabs save dispatches too, so read them again before each write.
  const { [commentId]: current, ...others } = readDispatches(dispatches.get());
  // A receipt is proof of a delivery. A failure that another tab reports later can't undo it.
  const keep = current && "deliveryId" in current && !("deliveryId" in next);
  const entries = Object.entries({ ...others, [commentId]: keep ? current : next });
  const saved = Object.fromEntries(entries.slice(-storedLimit));
  dispatches.set(saved);
  try {
    localStorage.setItem(storageKey, JSON.stringify(saved));
  } catch {
    // Storage can be blocked. The dispatches then last until the page closes.
  }
}

/** The comments whose webhook is on its way from this tab. */
export const sending = new Store<ReadonlySet<string>>(new Set());

/** Marks a webhook as on its way while the work runs. Does nothing if it already is. */
export async function whileSending(commentId: string, work: () => Promise<void>) {
  if (sending.get().has(commentId)) return;
  sending.set(new Set([...sending.get(), commentId]));
  try {
    await work();
  } finally {
    const rest = new Set(sending.get());
    rest.delete(commentId);
    sending.set(rest);
  }
}

async function attempt(board: string, payload: FeedbackInput) {
  try {
    return await sendFeedback(board, payload);
  } catch (error) {
    if (!(error instanceof RequestError && error.status === 409)) throw error;
    if (error instanceof AgentChangedError) throw error;
    if (payload.expectedRevision === undefined) throw error;
    // The operator kept drawing. The screenshot stays useful, but its position on the board
    // may have changed, so leave out the values that map its pixels to the board.
    const { expectedRevision, pixelWidth, pixelHeight, padding, ...rest } = payload;
    return sendFeedback(board, rest);
  }
}

/** Sends a task to its target, or sends it again after a failure. Never throws. */
export const dispatchTask = (...args: Parameters<typeof deliver>) =>
  whileSending(args[1], async () => {
    await deliver(...args);
  });

/** Sends work already marked as on its way. Returns true if an unsent payload needs a new route. */
export async function deliver(
  board: string,
  commentId: string,
  dispatch: Dispatch,
  report: (error: unknown) => string,
  boardMeta?: BoardRoute,
  targets?: readonly FeedbackTarget[],
  agents?: readonly AgentSession[],
) {
  let { agentId } = dispatch;
  let attempted = false;
  let activePayload: PendingFeedbackInput | undefined =
    "payload" in dispatch ? dispatch.payload : undefined;
  try {
    if ("deliveryId" in dispatch) {
      const options = agentId === undefined ? undefined : { expectedAgentId: agentId };
      const { status, lastError } = await retryFeedback(board, dispatch.deliveryId, options);
      saveDispatch(commentId, { ...dispatch, state: status, error: lastError ?? "" });
      return;
    }
    let payload: FeedbackInput;
    if (dispatch.payload.targetId) {
      payload = dispatch.payload as FeedbackInput;
    } else {
      const route = await resolveRoute(board, boardMeta, targets, agents);
      if (!route) {
        removeDispatch(commentId);
        return;
      }
      if (agentId === undefined) agentId = route.agentId;
      payload = { ...dispatch.payload, targetId: route.targetId, expectedAgentId: agentId };
      activePayload = payload;
    }
    // The stored state must already be right if the page closes at this point.
    attempted = true;
    saveDispatch(commentId, {
      state: "unconfirmed",
      error: "Sending was interrupted.",
      payload,
      agentId,
    });
    const { status, lastError, deliveryId } = await attempt(board, payload);
    saveDispatch(commentId, { state: status, error: lastError ?? "", deliveryId, agentId });
  } catch (failure) {
    if (failure instanceof AgentChangedError) {
      const current = readDispatches(dispatches.get())[commentId];
      if ("deliveryId" in dispatch) {
        if (
          !current ||
          ("deliveryId" in current &&
            current.deliveryId === dispatch.deliveryId &&
            current.agentId === agentId)
        ) {
          removeDispatch(commentId);
        }
        return;
      }
      // Another tab may already have a receipt or a newer route for this task.
      if (current && ("deliveryId" in current || current.agentId !== agentId)) return;
      removeDispatch(commentId);
      return true;
    }
    const error = report(failure) || "Sign in, then try again.";
    if ("deliveryId" in dispatch) {
      // Another tab may have retried it already.
      saveDispatch(commentId, { ...dispatch, error });
      await refreshDispatch(board, commentId).catch(() => {});
      return;
    }
    // Only a client error or a pre-send lookup failure proves the target wasn't notified.
    const refused =
      !attempted ||
      (failure instanceof RequestError && failure.status >= 400 && failure.status < 500);
    saveDispatch(commentId, {
      state: refused ? dispatch.state : "unconfirmed",
      error,
      payload: activePayload ?? dispatch.payload,
      agentId,
    });
  }
}

/** Another tab can retry a delivery, and a pending one completes on the server. */
export async function refreshDispatch(board: string, commentId: string) {
  const current = dispatches.get()[commentId];
  if (!current || !("deliveryId" in current)) return;
  const deliveries = await listDeliveries(board);
  const found = deliveries.find(({ deliveryId }) => deliveryId === current.deliveryId);
  if (!found || found.status === current.state) return;
  saveDispatch(commentId, { ...current, state: found.status, error: found.lastError ?? "" });
}

/** Keeps a visible delivery up to date while its state can still change. */
export function useDispatchRefresh(
  board: string,
  /** Nothing while this tab is sending it. */
  commentId: string | undefined,
  state: Dispatch["state"] | undefined,
  report: (error: unknown) => string,
) {
  useEffect(() => {
    if (!commentId || (state !== "failed" && state !== "pending")) return;
    const refresh = () => void refreshDispatch(board, commentId).catch(report);
    refresh();
    if (state !== "pending") return;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [board, commentId, state, report]);
}
