import type { BoardComment, CommentEvent } from "@whiteboard/shared";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { type NewAnchor, createComment, deleteComment, resolveThread } from "./api";
import type { Editor, View } from "./canvas";
import { REPLY_AUTHOR, isChat } from "./chat";
import type { Thread } from "./comments";
import { Icon } from "./icons";
import type { Point } from "./pins";
import { anchorLabel, describeElement } from "./scene";
import { ErrorText, IconButton, Segments, Time, useAction, useDraft } from "./ui";

type Filter = "all" | "open" | "resolved";

export function CommentsPanel({
  hidden,
  boardId,
  editor,
  view,
  threads,
  error,
  active,
  point,
  onActivate,
  onPickPoint,
  onClearPoint,
  onEvent,
  onReload,
  onClose,
}: {
  hidden: boolean;
  boardId: string;
  editor: Editor | undefined;
  view: View;
  threads: Thread[] | undefined;
  error: string;
  active?: string;
  point?: Point;
  onActivate: (thread: Thread) => void;
  onPickPoint: () => void;
  onClearPoint: (sent?: Point) => void;
  onEvent: (event: CommentEvent) => void;
  onReload: () => Promise<void>;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState<Filter>("open");
  const open = threads?.filter(({ resolved }) => !resolved).length ?? 0;
  const total = threads?.length ?? 0;
  const activeThread = threads?.find(({ threadId }) => threadId === active);
  const activeResolved = activeThread?.resolved;

  // A pin can point to a thread that the current filter hides.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new active thread changes the filter
  useEffect(() => {
    if (activeResolved === undefined) return;
    if (filter !== "all" && (filter === "resolved") !== activeResolved) setFilter("all");
  }, [active]);

  const shown = threads?.filter(
    ({ resolved }) => filter === "all" || (filter === "resolved") === resolved,
  );

  return (
    <aside className="dock panel" aria-label="Comments" hidden={hidden}>
      <header className="dock-header">
        <h2>Comments</h2>
        <IconButton icon="close" label="Close comments" onClick={onClose} />
      </header>
      <div className="dock-scroll">
        <Composer
          boardId={boardId}
          editor={editor}
          view={view}
          point={point}
          onPickPoint={onPickPoint}
          onClearPoint={onClearPoint}
          onCreated={(comment) => {
            onEvent({ type: "comment:created", boardId, comment });
            if (filter === "resolved") setFilter("open");
          }}
        />
        <div className="thread-filter">
          <Segments
            label="Filter comments"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: "All", count: total },
              { value: "open", label: "Open", count: open },
              { value: "resolved", label: "Resolved", count: total - open },
            ]}
          />
        </div>
        {error && (
          <div className="notice">
            <ErrorText>{error}</ErrorText>
            <button type="button" className="button" onClick={onReload}>
              Try again
            </button>
          </div>
        )}
        {!threads && !error && <p className="notice">Loading comments…</p>}
        {shown && !shown.length && (
          <p className="notice">
            {!total
              ? "No comments yet. Write one above for the whole board, or select an element to attach it there."
              : filter === "open"
                ? "Every comment is resolved."
                : "No resolved comments."}
          </p>
        )}
        <ol className="threads">
          {shown?.map((thread) => (
            <ThreadItem
              key={thread.threadId}
              boardId={boardId}
              editor={editor}
              thread={thread}
              active={thread.threadId === active}
              visible={!hidden}
              onActivate={onActivate}
              onEvent={onEvent}
              onReload={onReload}
            />
          ))}
        </ol>
      </div>
    </aside>
  );
}

function Composer({
  boardId,
  editor,
  view,
  point,
  onPickPoint,
  onClearPoint,
  onCreated,
}: {
  boardId: string;
  editor: Editor | undefined;
  view: View;
  point?: Point;
  onPickPoint: () => void;
  onClearPoint: (sent?: Point) => void;
  onCreated: (comment: BoardComment) => void;
}) {
  const [body, setBody, clearSentBody] = useDraft(`comment:${boardId}`);
  const [attach, setAttach] = useState<"board" | "element">("board");
  const { pending, error, run } = useAction();
  const elements = editor?.api.getSceneElements() ?? [];
  const selected = view.selectedIds.length === 1 ? view.selectedIds[0] : undefined;
  const kind = point ? "point" : selected ? attach : "board";

  useEffect(() => setAttach(selected ? "element" : "board"), [selected]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!editor) return;
    const anchor: NewAnchor = point
      ? { type: "point", ...point }
      : kind === "element" && selected
        ? { type: "element", elementId: selected }
        : { type: "board" };
    await run(async () => {
      // The server can only attach a comment to an element that it has stored.
      if (anchor.type === "element" && !(await editor.sync.flush())) {
        throw new Error(
          "Some edits aren't saved yet. Wait for the connection, or undo the edit that can't be saved, and try again.",
        );
      }
      onCreated(await createComment(boardId, { body: body.trim(), anchor }));
      // Text written during the request is a new draft, and it keeps its point.
      if (clearSentBody(body) && point) onClearPoint(point);
    });
  }

  return (
    <form className="composer" onSubmit={submit}>
      <Segments
        label="Attach comment to"
        value={kind}
        onChange={(value) => {
          if (value === "point") {
            onPickPoint();
          } else {
            onClearPoint();
            setAttach(value);
          }
        }}
        options={[
          { value: "board", label: "Board" },
          { value: "element", label: "Selection", disabled: !selected },
          { value: "point", label: "Point" },
        ]}
      />
      <label>
        <span className="sr-only">New comment</span>
        <textarea
          value={body}
          rows={3}
          maxLength={8192}
          placeholder="Write a comment"
          onChange={(event) => setBody(event.target.value)}
        />
      </label>
      <div className="composer-footer">
        <span className="hint">
          {kind === "point"
            ? "On the selected point"
            : kind === "element" && selected
              ? `On ${describeElement(elements, selected) ?? "element"}`
              : view.selectedIds.length > 1
                ? "Select a single element to attach to it"
                : "On the whole board"}
        </span>
        <button
          type="submit"
          className="button primary"
          disabled={!editor || pending || !body.trim()}
        >
          Comment
        </button>
      </div>
      <ErrorText>{error}</ErrorText>
    </form>
  );
}

function ThreadItem({
  boardId,
  editor,
  thread,
  active,
  visible,
  onActivate,
  onEvent,
  onReload,
}: {
  boardId: string;
  editor: Editor | undefined;
  thread: Thread;
  active: boolean;
  visible: boolean;
  onActivate: (thread: Thread) => void;
  onEvent: (event: CommentEvent) => void;
  onReload: () => Promise<void>;
}) {
  const item = useRef<HTMLLIElement>(null);
  const [replying, setReplying] = useState(false);
  const [reply, setReply, clearSentReply] = useDraft(`reply:${thread.threadId}`);
  const [deleting, setDeleting] = useState<string>();
  const { pending, error, run } = useAction();
  const { anchor, orphaned, resolved, number } = thread;
  const chat = isChat(thread);
  const label = chat
    ? "Agent chat"
    : anchorLabel(editor?.api.getSceneElements() ?? [], anchor, orphaned);

  useEffect(() => {
    if (active && visible) item.current?.scrollIntoView({ block: "nearest" });
  }, [active, visible]);

  async function submitReply(event: FormEvent) {
    event.preventDefault();
    await run(async () => {
      const comment = await createComment(boardId, {
        // This reply isn't a prompt, but the chat must not show it as an agent's message.
        ...(chat && { author: REPLY_AUTHOR }),
        body: reply.trim(),
        threadId: thread.threadId,
      });
      onEvent({ type: "comment:created", boardId, comment });
      if (clearSentReply(reply)) setReplying(false);
    });
  }

  const toggleResolved = () =>
    run(async () => {
      const [first] = thread.comments;
      if (!first) return;
      // This changes the whole thread, but the response holds only one comment.
      await resolveThread(boardId, first.id, !resolved);
      await onReload();
    });

  const remove = (comment: BoardComment) =>
    run(async () => {
      await deleteComment(boardId, comment.id);
      onEvent({ type: "comment:deleted", boardId, comment });
    });

  return (
    <li
      ref={item}
      className="thread"
      data-active={active || undefined}
      aria-label={`Comment ${number}`}
    >
      <div className="thread-header">
        <span className="thread-number" data-resolved={resolved || undefined}>
          {number}
        </span>
        {anchor.type === "board" ? (
          <span className="anchor">{label}</span>
        ) : (
          <button
            type="button"
            className="anchor"
            title={`Show on board: ${label}`}
            onClick={() => onActivate(thread)}
          >
            <Icon name="target" />
            <span>{label}</span>
          </button>
        )}
        {resolved && <span className="tag success">Resolved</span>}
      </div>
      {orphaned && (
        <p className="orphaned">
          <Icon name="alert" />
          Element deleted
        </p>
      )}
      <ul>
        {thread.comments.map((comment) => (
          <li key={comment.id} className="comment">
            <div className="comment-meta">
              <strong>{comment.author}</strong>
              <Time value={comment.createdAt} />
              {deleting !== comment.id && (
                <IconButton
                  className="row-action"
                  icon="trash"
                  label={`Delete comment by ${comment.author}`}
                  onClick={() => setDeleting(comment.id)}
                />
              )}
            </div>
            <p className="comment-body">{comment.body}</p>
            {deleting === comment.id && (
              <div className="confirm">
                <span>Delete this comment?</span>
                <button type="button" className="button" onClick={() => setDeleting(undefined)}>
                  Keep
                </button>
                <button
                  type="button"
                  className="button danger"
                  disabled={pending}
                  onClick={() => remove(comment)}
                >
                  Delete
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {replying ? (
        <form className="reply" onSubmit={submitReply}>
          <label>
            <span className="sr-only">Reply to comment {number}</span>
            <textarea
              // biome-ignore lint/a11y/noAutofocus: the operator just asked to write a reply
              autoFocus
              value={reply}
              rows={2}
              maxLength={8192}
              placeholder="Write a reply"
              onChange={(event) => setReply(event.target.value)}
            />
          </label>
          <div className="thread-actions">
            <button type="submit" className="button primary" disabled={pending || !reply.trim()}>
              Reply
            </button>
            <button type="button" className="button" onClick={() => setReplying(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="thread-actions">
          <button type="button" className="button" onClick={() => setReplying(true)}>
            Reply
          </button>
          <button type="button" className="button" disabled={pending} onClick={toggleResolved}>
            {resolved ? "Reopen" : "Resolve"}
          </button>
        </div>
      )}
      <ErrorText>{error}</ErrorText>
    </li>
  );
}
