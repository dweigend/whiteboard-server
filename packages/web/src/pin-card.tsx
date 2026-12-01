import { useCallback, useEffect, useState } from "react";
import { deleteComment, discardOrigin, resolveThread } from "./api";
import { type Pin, authorName } from "./comments";
import { type Dispatch, dispatchTask, refreshDispatch } from "./dispatch";
import { Floating, useScene } from "./floating";
import { Icon } from "./icons";
import { PromptField } from "./magic-pen";
import {
  type Draft,
  type TaskContext,
  followUp,
  forgetReply,
  removeDraft,
  saveTask,
} from "./outbox";
import { needsRetry, pinIcon, pinStatus } from "./pins";
import {
  anchorLabel,
  anchorPoint,
  originCounts,
  targetBounds,
  targetLabel,
  targetPoint,
} from "./scene";
import { RequestError } from "./sync";
import { ErrorText, Time, useAction, useDraft } from "./ui";

/** Shows one task: what was asked, what the agent answered, and what it drew. */
export function PinCard({
  context,
  pin,
  dispatches,
  sending,
  onDeleted,
  onReload,
  onClose,
}: {
  context: TaskContext;
  pin: Pin;
  dispatches: Readonly<Record<string, Dispatch>>;
  sending: ReadonlySet<string>;
  onDeleted: (comment: { id: string }) => void;
  onReload: () => Promise<void>;
  onClose: () => void;
}) {
  const { boardId, editor } = context;
  const { api, sync } = editor;
  const { elements } = useScene(api);
  const [reply, setReply, clearSentReply] = useDraft(`reply:${pin.threadId}`);
  const [deleting, setDeleting] = useState(false);
  const { pending, error, run } = useAction();
  const point = anchorPoint(elements, pin);
  const comments = [pin, ...pin.replies];
  const closed = pin.status === "done";

  // Agents tag their work with the task or with the webhook that told them about it.
  const origins = comments.flatMap(({ id }) => {
    const dispatch = dispatches[id];
    return dispatch && "deliveryId" in dispatch ? [id, dispatch.deliveryId] : [id];
  });
  const drawn = originCounts(elements, origins);
  const drawnCount = [...drawn.values()].reduce((sum, count) => sum + count, 0);

  const discard = () =>
    run(async () => {
      for (const origin of drawn.keys()) {
        for (const again of [false, true]) {
          if (again) await sync.resync();
          if (!(await sync.flush())) {
            throw new Error("Some edits aren't saved yet. Wait a moment, then try again.");
          }
          try {
            await discardOrigin(boardId, origin, sync.revision);
            break;
          } catch (failure) {
            const conflict = failure instanceof RequestError && failure.status === 409;
            if (!conflict) throw failure;
            if (again) {
              await sync.resync();
              throw new Error("The board is still changing. Look at the result, then try again.");
            }
          }
        }
      }
    });

  const setDone = (done: boolean) =>
    run(async () => {
      await resolveThread(boardId, pin.id, done);
      // This changes the whole thread, but the response holds only one comment.
      await onReload();
    });

  const remove = () =>
    run(async () => {
      // Replies first: if this stops halfway, the task is still there to try again.
      for (const { id } of [...comments].reverse()) {
        await deleteComment(boardId, id).catch((failure: unknown) => {
          if (!(failure instanceof RequestError && failure.status === 404)) throw failure;
        });
        onDeleted({ id });
      }
      onClose();
    });

  return (
    <Floating
      api={api}
      className="pin-card"
      target={point && { ...point, width: 0, height: 0 }}
      pin
      title={
        <span className="status-pill" data-kind={pin.kind} data-status={pin.status}>
          <Icon name={pinIcon(pin)} />
          {pinStatus(pin)}
        </span>
      }
      hint={anchorLabel(elements, pin)}
      onClose={onClose}
    >
      <div className="floating-scroll">
        <div className="pin-prompt">
          <p className="pin-text">{pin.body}</p>
          {pin.snapshotSha256 && <Snapshot sha256={pin.snapshotSha256} />}
        </div>
        <Delivery context={context} id={pin.id} dispatches={dispatches} sending={sending} />
        {pin.replies.length > 0 && (
          <ol className="replies" aria-label="Replies">
            {pin.replies.map((comment) => (
              <li key={comment.id}>
                <div className="reply-meta">
                  <strong>{authorName(comment)}</strong>
                  <Time value={comment.createdAt} />
                </div>
                <p className="pin-text">{comment.body}</p>
                <Delivery
                  context={context}
                  id={comment.id}
                  dispatches={dispatches}
                  sending={sending}
                />
              </li>
            ))}
          </ol>
        )}
      </div>
      {drawnCount > 0 && (
        <button type="button" className="button discard" disabled={pending} onClick={discard}>
          <Icon name="undo" />
          Discard AI result
          <span className="hint">
            {drawnCount} {drawnCount === 1 ? "element" : "elements"}
          </span>
        </button>
      )}
      <PromptField
        value={reply}
        label="Follow-up"
        placeholder={pin.kind === "note" ? "Reply" : "Follow up"}
        submitLabel="Send"
        disabled={pending}
        onChange={(text) => {
          if (!text.trim()) forgetReply(pin);
          setReply(text);
        }}
        onSubmit={(body) =>
          run(async () => {
            await followUp(context, pin, body);
            clearSentReply(reply);
            await onReload();
          })
        }
      />
      <ErrorText>{error}</ErrorText>
      <footer className="pin-actions">
        {deleting ? (
          <>
            <span className="hint">Delete this {pin.kind === "note" ? "note" : "task"}?</span>
            <button type="button" className="button quiet" onClick={() => setDeleting(false)}>
              Keep
            </button>
            <button type="button" className="button danger" disabled={pending} onClick={remove}>
              Delete
            </button>
          </>
        ) : (
          <>
            {!closed && (
              <button
                type="button"
                className="button quiet"
                disabled={pending}
                onClick={() => setDone(true)}
              >
                {pin.kind === "note" ? "Resolve" : "Mark done"}
              </button>
            )}
            {/* An agent can also stop without finishing. Reopening puts its task back. */}
            {pin.status !== "open" && (
              <button
                type="button"
                className="button quiet"
                disabled={pending}
                onClick={() => setDone(false)}
              >
                Reopen
              </button>
            )}
            <button type="button" className="button quiet" onClick={() => setDeleting(true)}>
              Delete
            </button>
          </>
        )}
      </footer>
    </Floating>
  );
}

function Snapshot({ sha256 }: { sha256: string }) {
  return (
    <a
      className="snapshot"
      href={`/api/assets/${sha256}`}
      target="_blank"
      rel="noreferrer"
      title="Open the screenshot that the AI sees"
    >
      <img src={`/api/assets/${sha256}`} alt="Screenshot for the AI" loading="lazy" />
    </a>
  );
}

/** Says nothing unless a webhook needs attention. Most tasks never have one. */
function Delivery({
  context: { boardId, board, targets, report },
  id,
  dispatches,
  sending,
}: {
  context: TaskContext;
  id: string;
  dispatches: Readonly<Record<string, Dispatch>>;
  sending: ReadonlySet<string>;
}) {
  const dispatch = dispatches[id];
  const busy = sending.has(id);
  const state = dispatch?.state;
  const refresh = useCallback(
    () => void refreshDispatch(boardId, id).catch(report),
    [boardId, id, report],
  );

  useEffect(() => {
    if (busy || (state !== "failed" && state !== "pending")) return;
    refresh();
    if (state !== "pending") return;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [busy, state, refresh]);

  if (!dispatch || busy || !needsRetry(dispatch)) return null;
  return (
    <div className="delivery">
      <p>
        <strong>{state === "unconfirmed" ? "Delivery not confirmed." : "Not delivered."}</strong>{" "}
        {dispatch.error}
      </p>
      <button
        type="button"
        className="button"
        onClick={() => void dispatchTask(boardId, id, dispatch, report, board, targets)}
      >
        <Icon name="retry" />
        Retry
      </button>
    </div>
  );
}

/** A task that isn't on the server yet. */
export function DraftCard({
  context,
  draft,
  onClose,
}: {
  context: TaskContext;
  draft: Draft;
  onClose: () => void;
}) {
  const { api } = context.editor;
  const { elements } = useScene(api);
  const point = targetPoint(elements, draft.target);
  const failed = draft.error !== "";
  return (
    <Floating
      api={api}
      className="pin-card"
      target={point ? { ...point, width: 0, height: 0 } : targetBounds(elements, draft.target)}
      pin
      title={
        <span className="status-pill" data-status={failed ? "failed" : "saving"}>
          <Icon name={failed ? "alert" : "spark"} />
          {failed ? "Not saved" : "Saving"}
        </span>
      }
      hint={targetLabel(elements, draft.target)}
      onClose={onClose}
    >
      <div className="floating-scroll">
        <p className="pin-text">{draft.body}</p>
      </div>
      {failed && (
        <>
          <ErrorText>{draft.error}</ErrorText>
          <footer className="pin-actions">
            <button
              type="button"
              className="button primary"
              onClick={() => void saveTask(context, draft)}
            >
              Try again
            </button>
            <button
              type="button"
              className="button quiet"
              onClick={() => {
                removeDraft(draft.id);
                onClose();
              }}
            >
              Delete
            </button>
          </footer>
        </>
      )}
    </Floating>
  );
}
