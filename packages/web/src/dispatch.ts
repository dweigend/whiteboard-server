import {
  type BoardMetadata,
  type FeedbackTarget,
  sendFeedback as schema,
} from "@whiteboard/shared";
import {
  type FeedbackInput,
  listBoards,
  listDeliveries,
  listTargets,
  retryFeedback,
  sendFeedback,
} from "./api";
import { Store } from "./store";
import { RequestError } from "./sync";

/** Leaves room in the 8,192 character note for the instructions that follow the prompt. */
export const PROMPT_LIMIT = 7900;

export type PendingFeedbackInput = Omit<FeedbackInput, "targetId"> & { targetId?: string };

/**
 * The webhook of one task. Without a receipt, the stored payload can be sent again.
 * The server links a payload to its first delivery through the idempotency key.
 */
export type Dispatch =
  | { state: "unsent" | "unconfirmed"; error: string; payload: PendingFeedbackInput }
  | { state: "pending" | "delivered" | "failed"; error: string; deliveryId: string };

/** Agents that work through MCP need no target. The webhook only tells one to start. */
export function jsonTarget(
  board: Pick<BoardMetadata, "feedbackTargetId"> | undefined,
  targets: readonly FeedbackTarget[],
) {
  const json = targets.filter(({ format }) => format === "json");
  return json.find(({ id }) => id === board?.feedbackTargetId) ?? json[0];
}

/** Resolves the board's assigned JSON target, fetching targets or board metadata if needed. */
export async function resolveJsonTarget(
  boardId: string,
  board: Pick<BoardMetadata, "feedbackTargetId"> | undefined,
  targets: readonly FeedbackTarget[] | undefined,
) {
  const available = targets ?? (await listTargets());
  const json = available.filter(({ format }) => format === "json");
  if (!json.length) return undefined;
  if (json.length === 1) return json[0];
  let resolvedBoard = board;
  if (!resolvedBoard) {
    resolvedBoard = (await listBoards(true)).find(({ id }) => id === boardId);
    if (!resolvedBoard) throw new Error("Board settings could not be loaded.");
  }
  return jsonTarget(resolvedBoard, json);
}

/** The envelope holds every thread, so the note says which one belongs to this task. */
export const taskNote = (prompt: string, pin: { id: string; threadId: string }) =>
  `${prompt}\n\nReply in comment thread ${pin.threadId}. Set the status of comment ${pin.id} and use that ID as the origin of new elements.`;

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
  const { state, error, payload, deliveryId } = (value ?? {}) as Record<string, unknown>;
  if (typeof error !== "string") return false;
  return state === "unsent" || state === "unconfirmed"
    ? isPendingPayload(payload)
    : (state === "pending" || state === "delivered" || state === "failed") &&
        typeof deliveryId === "string";
}

function removeDispatch(commentId: string) {
  const { [commentId]: _removed, ...rest } = { ...dispatches.get(), ...readDispatches() };
  dispatches.set(rest);
  try {
    localStorage.setItem(storageKey, JSON.stringify(rest));
  } catch {
    // Storage can be blocked.
  }
}

/** Deliveries don't name their comment, so this browser remembers which one it sent. */
export function readDispatches(): Record<string, Dispatch> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "{}");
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
  const { [commentId]: current, ...others } = { ...dispatches.get(), ...readDispatches() };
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

async function attempt(board: string, payload: FeedbackInput) {
  try {
    return await sendFeedback(board, payload);
  } catch (error) {
    if (!(error instanceof RequestError && error.status === 409)) throw error;
    if (payload.expectedRevision === undefined) throw error;
    // The operator kept drawing. The screenshot stays useful, but its position on the board
    // may have changed, so leave out the values that map its pixels to the board.
    const { expectedRevision, pixelWidth, pixelHeight, padding, ...rest } = payload;
    return sendFeedback(board, rest);
  }
}

/** Sends a task to its target, or sends it again after a failure. Never throws. */
export async function dispatchTask(
  board: string,
  commentId: string,
  dispatch: Dispatch,
  report: (error: unknown) => string,
  boardMeta?: Pick<BoardMetadata, "feedbackTargetId">,
  targets?: readonly FeedbackTarget[],
) {
  if (sending.get().has(commentId)) return;
  sending.set(new Set([...sending.get(), commentId]));
  let attempted = false;
  let activePayload: PendingFeedbackInput | undefined =
    "payload" in dispatch ? dispatch.payload : undefined;
  try {
    if ("deliveryId" in dispatch) {
      const { status, lastError } = await retryFeedback(board, dispatch.deliveryId);
      saveDispatch(commentId, { ...dispatch, state: status, error: lastError ?? "" });
      return;
    }
    let payload: FeedbackInput;
    if (dispatch.payload.targetId) {
      payload = dispatch.payload as FeedbackInput;
    } else {
      const agent = await resolveJsonTarget(board, boardMeta, targets);
      if (!agent) {
        removeDispatch(commentId);
        return;
      }
      payload = { ...dispatch.payload, targetId: agent.id };
      activePayload = payload;
    }
    // The stored state must already be right if the page closes at this point.
    attempted = true;
    saveDispatch(commentId, {
      state: "unconfirmed",
      error: "Sending was interrupted.",
      payload,
    });
    const { status, lastError, deliveryId } = await attempt(board, payload);
    saveDispatch(commentId, { state: status, error: lastError ?? "", deliveryId });
  } catch (failure) {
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
    });
  } finally {
    const rest = new Set(sending.get());
    rest.delete(commentId);
    sending.set(rest);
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
