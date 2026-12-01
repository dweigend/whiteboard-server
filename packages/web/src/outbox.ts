import type { BoardComment, BoardMetadata, FeedbackTarget } from "@whiteboard/shared";
import { createComment, uploadAsset } from "./api";
import type { Editor } from "./canvas";
import { OPERATOR, type Pin } from "./comments";
import {
  type PendingFeedbackInput,
  dispatchTask,
  resolveJsonTarget,
  saveDispatch,
  taskKey,
  taskNote,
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
  { boardId, board, targets, editor, report }: TaskContext,
  comment: BoardComment,
  pin: Pick<Pin, "id" | "threadId">,
  target: Target,
  captured: Snapshot | undefined,
) {
  let targetId: string | undefined;
  let lookupError: unknown;
  try {
    const agent = await resolveJsonTarget(boardId, board, targets);
    if (!agent) return;
    targetId = agent.id;
  } catch (failure) {
    lookupError = failure;
  }
  // The agent should see the latest board, but it doesn't have to wait until drawing stops.
  await editor.sync.flush(2000);
  const pngSha256 = comment.snapshotSha256 ?? undefined;
  const selected = target.type === "selection" && target.ids.length <= SELECTION_LIMIT;
  const payload: PendingFeedbackInput = {
    ...(targetId && { targetId }),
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
    });
    return;
  }
  saveDispatch(comment.id, { state: "unsent", error: "Sending was interrupted.", payload });
  await dispatchTask(
    boardId,
    comment.id,
    { state: "unsent", error: "", payload },
    report,
    board,
    targets,
  );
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
