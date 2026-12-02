import type { AgentSession, BoardComment, BoardMetadata, FeedbackTarget } from "@whiteboard/shared";
import { createComment, uploadAsset } from "./api";
import type { Editor } from "./canvas";
import { OPERATOR, type Pin } from "./comments";
import {
  type Dispatch,
  type PendingFeedbackInput,
  deliver,
  dispatches,
  handoffKey,
  handoffNote,
  needsRetry,
  removeDispatch,
  resolveRoute,
  saveDispatch,
  sending,
  taskKey,
  taskNote,
  whileSending,
} from "./dispatch";
import {
  SCREENSHOT_PADDING,
  type Snapshot,
  type Target,
  pinTarget,
  pngSize,
  snapshot,
  targetAnchor,
} from "./scene";
import { Store } from "./store";

/** A task that the server hasn't saved yet. Its text must never get lost. */
export type Draft = {
  /** Also the idempotency key, so trying again after a lost response adds no second task. */
  id: string;
  boardId: string;
  body: string;
  target: Target;
  error: string;
  /** Taken when the operator submits the task, so a later attempt shows the same board. */
  captured: Promise<Snapshot | undefined>;
};

export type TaskContext = {
  boardId: string;
  board: BoardMetadata | undefined;
  targets: FeedbackTarget[] | undefined;
  agents: AgentSession[] | undefined;
  editor: Editor;
  report: (error: unknown) => string;
  onCreated: (comment: BoardComment) => void;
};

/** More IDs than this could exceed the size limit of a webhook request. */
const SELECTION_LIMIT = 2000;

export const outbox = new Store<readonly Draft[]>([]);

const updateDraft = (id: string, changes: Partial<Draft>) =>
  outbox.set(outbox.get().map((draft) => (draft.id === id ? { ...draft, ...changes } : draft)));

export const removeDraft = (id: string) =>
  outbox.set(outbox.get().filter((draft) => draft.id !== id));

// A task is useful without its screenshot, so a failed capture doesn't stop it.
const capture = (editor: Editor, target: Target) =>
  snapshot(editor.api, target).catch((error: unknown) => {
    console.warn("The screenshot for a task failed", error);
    return undefined;
  });

async function upload(captured: Snapshot | undefined) {
  if (!captured) return;
  return uploadAsset(captured.image);
}

/** Tells the configured agent about a task. Without a JSON target, agents poll over MCP. */
async function notify(
  { boardId, targets, agents, editor, report }: TaskContext,
  comment: BoardComment,
  pin: Pick<Pin, "id" | "threadId">,
  target: Target,
  captured: Snapshot | undefined,
) {
  let targetId: string | undefined;
  let agentId: string | null | undefined;
  let lookupError: unknown;
  try {
    const route = await resolveRoute(boardId, undefined, targets, agents);
    if (!route) return;
    ({ targetId, agentId } = route);
  } catch (failure) {
    lookupError = failure;
  }
  // The agent should see the latest board, but it doesn't have to wait until drawing stops.
  await editor.sync.flush(2000);
  const pngSha256 = comment.snapshotSha256 ?? undefined;
  const selected = target.type === "selection" && target.ids.length <= SELECTION_LIMIT;
  const payload: PendingFeedbackInput = {
    ...(targetId && { targetId }),
    ...(agentId !== undefined && { expectedAgentId: agentId }),
    note: taskNote(comment.body, pin),
    idempotencyKey: taskKey(comment.id),
    selectedIds: selected
      ? target.ids
      : target.type === "element" || target.type === "selection"
        ? [target.elementId]
        : [],
    screenshotScope: !pngSha256 ? "none" : selected ? "selection" : "board",
    ...(pngSha256 && { pngSha256 }),
    // The server takes the bounds of the selection from the board, so they must match.
    ...(pngSha256 &&
      selected &&
      captured?.current() &&
      !editor.sync.unsaved && {
        ...(await pngSize(captured.image)),
        padding: SCREENSHOT_PADDING,
        expectedRevision: editor.sync.revision,
      }),
  };
  if (lookupError !== undefined) {
    saveDispatch(comment.id, {
      state: "unsent",
      error: report(lookupError) || "Sign in, then try again.",
      payload,
      agentId,
    });
    return;
  }
  const dispatch: Dispatch = {
    state: "unsent",
    error: "Sending was interrupted.",
    payload,
    agentId,
  };
  await whileSending(comment.id, async () => {
    saveDispatch(comment.id, dispatch);
    if (await deliver(boardId, comment.id, dispatch, report)) {
      // The board changed after the lookup. Resolve the route again with the same task key.
      const { targetId, expectedAgentId, ...unrouted } = payload;
      const retry = { ...dispatch, payload: unrouted, agentId: undefined };
      saveDispatch(comment.id, retry);
      await deliver(boardId, comment.id, retry, report);
    }
  });
}

/** Switches back to an agent while its earlier handoff, which may be refused, is on its way. */
const repeatedHandoffs = new Map<string, () => Promise<void>>();

/** Wakes a newly assigned agent if tasks are waiting for it. The board must be assigned already. */
export async function handOff(
  context: TaskContext,
  agent: AgentSession,
  pins: readonly Pin[],
): Promise<void> {
  const { boardId, board, targets, editor, report } = context;
  const agentId = agent.id;
  const tasks = pins.filter(({ kind, status }) => kind === "ai_task" && status === "open");
  const key = handoffKey(boardId, agentId);
  if (!tasks.length) return;
  if (sending.get().has(key)) {
    repeatedHandoffs.set(key, () => handOff(context, agent, pins));
    return;
  }
  repeatedHandoffs.delete(key);
  const payload: PendingFeedbackInput = {
    // Without a key, because the same agent can take over again later.
    note: handoffNote(tasks),
    selectedIds: [],
    screenshotScope: "none",
    expectedAgentId: agentId,
  };
  const dispatch: Dispatch = {
    state: "unsent",
    error: "Sending was interrupted.",
    payload,
    agentId,
  };
  // Failures from now on can be about something that this handoff doesn't cover.
  const covered = tasks
    .flatMap(({ id, replies }) => [id, ...replies.map((reply) => reply.id)])
    .filter((id) => needsRetry(dispatches.get()[id]));
  // Saving the board can take a while, and no earlier failure should show up meanwhile.
  await whileSending(key, async () => {
    // The receipt of an earlier handoff would hide a failure of this one.
    removeDispatch(key);
    saveDispatch(key, dispatch);
    await editor.sync.flush(2000);
    await deliver(boardId, key, dispatch, report, board && { ...board, agentId }, targets, [agent]);
    if (dispatches.get()[key]?.state !== "delivered") return;
    for (const id of covered) {
      if (needsRetry(dispatches.get()[id]) && !sending.get().has(id)) removeDispatch(id);
    }
  });
  // The server refused it, but the board has this agent again.
  if (!dispatches.get()[key]) await repeatedHandoffs.get(key)?.();
}

/** Saves a task and then tells the agent. Returns immediately, so drawing can continue. */
export function submitTask(context: TaskContext, body: string, target: Target) {
  const draft: Draft = {
    id: crypto.randomUUID(),
    boardId: context.boardId,
    body,
    target,
    error: "",
    captured: capture(context.editor, target),
  };
  outbox.set([...outbox.get(), draft]);
  void saveTask(context, draft);
}

export async function saveTask(context: TaskContext, draft: Draft) {
  const { boardId, editor, report, onCreated } = context;
  const { id, body, target } = draft;
  updateDraft(id, { error: "" });
  let comment: BoardComment;
  let captured: Snapshot | undefined;
  try {
    captured = await draft.captured;
    const snapshotSha256 = await upload(captured);
    const anchor = targetAnchor(target);
    // Saving everything can take as long as the operator keeps drawing, so only wait for a
    // new element. The server can't attach a task to an element that it doesn't have.
    if (anchor.type === "element" && !editor.sync.stores(anchor.elementId)) {
      await editor.sync.flush();
      if (!editor.sync.stores(anchor.elementId)) {
        throw new Error(
          "The element isn't saved. Check the connection, or add the task to another element.",
        );
      }
    }
    comment = await createComment(boardId, {
      author: OPERATOR,
      kind: "ai_task",
      body,
      anchor,
      idempotencyKey: id,
      ...(snapshotSha256 && { snapshotSha256 }),
    });
  } catch (failure) {
    updateDraft(id, { error: report(failure) || "Sign in, then try again." });
    return;
  }
  onCreated(comment);
  removeDraft(id);
  await notify(context, comment, comment, target, captured);
}

/** Follow-ups that the server hasn't confirmed, by pin. Edited text is a new follow-up. */
const replies = new Map<string, { id: string; body: string }>();

function replyDraft(pin: Pin, body: string) {
  const current = replies.get(pin.id);
  if (current?.body === body) return current;
  const draft = { id: crypto.randomUUID(), body };
  replies.set(pin.id, draft);
  return draft;
}

/** Ends a follow-up, so sending the same text later is a new one. */
export const forgetReply = (pin: Pick<Pin, "id">) => replies.delete(pin.id);

/** Adds to a task. A finished task goes back to the queue, where agents look for work. */
export async function followUp(context: TaskContext, pin: Pin, body: string) {
  const { boardId, editor, onCreated } = context;
  const draft = replyDraft(pin, body);
  const task = pin.kind === "ai_task";
  const target = pinTarget(editor.api.getSceneElements(), pin);
  const captured = task ? await capture(editor, target) : undefined;
  const snapshotSha256 = await upload(captured);
  const reopen = task;
  const comment = await createComment(boardId, {
    author: OPERATOR,
    body,
    parentId: pin.id,
    idempotencyKey: draft.id,
    ...(reopen && { reopen }),
    ...(snapshotSha256 && { snapshotSha256 }),
  });
  if (replies.get(pin.id) === draft) replies.delete(pin.id);
  onCreated(comment);
  if (task) void notify(context, comment, pin, target, captured);
}
