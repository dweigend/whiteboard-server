import type { BoardComment, BoardMetadata, CommentEvent, FeedbackTarget } from "@whiteboard/shared";
import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createComment, resolveThread, sendFeedback, uploadScreenshot } from "./api";
import type { Editor, View } from "./canvas";
import {
  PROMPT_AUTHOR,
  PROMPT_LIMIT,
  type UnsentPrompt,
  chatTitle,
  isChat,
  isOperator,
  messageAuthor,
  promptKey,
  promptNote,
  readLinks,
  readUnsent,
  saveLink,
  saveUnsent,
} from "./chat";
import type { Thread } from "./comments";
import {
  Delivery,
  DeliveryStatus,
  ScopeField,
  TargetSelect,
  sendRevision,
  targetName,
  useDeliveries,
  useScope,
  useTarget,
} from "./delivery";
import { Icon } from "./icons";
import { RequestError } from "./sync";
import { ErrorText, IconButton, Time, useAction, useDraft, useReport } from "./ui";

const NEW_CHAT = "new";

export function ChatPanel({
  hidden,
  session,
  boardId,
  board,
  targets,
  editor,
  view,
  threads,
  error: loadError,
  onEvent,
  onReload,
  onClose,
}: {
  hidden: boolean;
  /** Changes after each sign-in so that the delivery states reload. */
  session: number;
  boardId: string;
  board: BoardMetadata | undefined;
  targets: FeedbackTarget[] | undefined;
  editor: Editor | undefined;
  view: View;
  threads: Thread[] | undefined;
  error: string;
  onEvent: (event: CommentEvent) => void;
  onReload: () => Promise<void>;
  onClose: () => void;
}) {
  const report = useReport();
  const [text, setText, clearSentText] = useDraft(`chat:${boardId}`);
  // Agent chat only sends JSON webhooks, even if the board's default is a multipart target.
  const jsonTargets = targets?.filter(({ format }) => format === "json");
  const { target, setTarget } = useTarget(board, jsonTargets);
  const [scope, setScope] = useScope(view);
  const [step, setStep] = useState("");
  const [chosen, setChosen] = useState<string>();
  const [links, setLinks] = useState(readLinks);
  const [unsent, setUnsent] = useState(readUnsent);
  /** The saved prompt that is on its way. */
  const [sending, setSending] = useState<string>();
  const history = useDeliveries(boardId, hidden, session);
  const { pending, error, run } = useAction();
  const input = useRef<HTMLTextAreaElement>(null);

  const chats = threads?.filter(isChat);
  const latest = chats?.[0]?.threadId;
  const chat =
    chosen === NEW_CHAT
      ? undefined
      : (chats?.find(({ threadId }) => threadId === chosen) ?? chats?.[0]);
  const ready = editor && target && threads && !pending;
  // Until the prompt is saved, it belongs to the chat that is open now.
  const preparing = pending && !sending;

  // A chat that starts in another tab must not replace the open one.
  useEffect(() => {
    if (!chosen && latest) setChosen(latest);
  }, [chosen, latest]);

  const { scroller, content, toEnd } = useStickToEnd();
  // biome-ignore lint/correctness/useExhaustiveDependencies: opening a chat shows its end
  useLayoutEffect(toEnd, [chat?.threadId, hidden, toEnd]);

  /** Saves the prompt, unless it is saved already, and sends it with the current board. */
  async function deliver(body: string, thread: Thread | undefined, saved?: BoardComment) {
    if (!editor || !target) return;
    let comment = saved;
    let requested = false;
    let unclear = saved !== undefined && unsent[saved.id]?.state === "not_confirmed";
    const keyOf = (id: string) => unsent[id]?.idempotencyKey ?? promptKey(id);
    // The stored state must already be right if the page closes at this point.
    const interrupted = (id: string, state: UnsentPrompt["state"]) =>
      saveUnsent(id, { state, idempotencyKey: keyOf(id), error: "Sending was interrupted." });
    setSending(saved?.id);
    try {
      const receipt = await sendRevision(
        editor,
        { selectedIds: view.selectedIds, scope, onStep: setStep },
        async ({ image, ...capture }) => {
          requested = false;
          const asset = image && (await uploadScreenshot(image));
          if (thread?.resolved && thread.comments[0]) {
            await resolveThread(boardId, thread.comments[0].id, false);
          }
          if (!comment) {
            comment = await createComment(boardId, {
              author: PROMPT_AUTHOR,
              body,
              ...(thread ? { threadId: thread.threadId } : { anchor: { type: "board" } }),
            });
            interrupted(comment.id, "not_sent");
            setSending(comment.id);
            onEvent({ type: "comment:created", boardId, comment });
            setChosen(comment.threadId);
            toEnd();
            clearSentText(text);
          }
          requested = true;
          interrupted(comment.id, "not_confirmed");
          return sendFeedback(boardId, {
            targetId: target.id,
            note: promptNote(body, comment.threadId),
            idempotencyKey: keyOf(comment.id),
            ...capture,
            ...(asset && { pngSha256: asset.sha256 }),
          });
        },
      );
      if (!comment) return;
      const { id } = comment;
      saveLink(id, receipt.deliveryId);
      setLinks((current) => ({ ...current, [id]: receipt.deliveryId }));
      history.record(receipt);
    } catch (failure) {
      if (!comment) throw failure;
      // Only a client error proves that the server didn't pass the prompt on. An earlier
      // attempt that stayed unclear can still have reached the target.
      const refused =
        failure instanceof RequestError && failure.status >= 400 && failure.status < 500;
      if (requested && failure instanceof RequestError && !refused) unclear = true;
      const { id } = comment;
      const prompt: UnsentPrompt = {
        state: unclear ? "not_confirmed" : "not_sent",
        idempotencyKey: keyOf(id),
        error: report(failure),
      };
      saveUnsent(id, prompt);
      setUnsent((current) => ({ ...current, [id]: prompt }));
    } finally {
      setSending(undefined);
      setStep("");
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const body = text.trim();
    if (ready && body) void run(() => deliver(body, chat));
  }

  function sendShortcut(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }

  const selected = view.selectedIds.length;

  return (
    <aside className="dock panel chat" aria-label="Agent chat" hidden={hidden}>
      <header className="dock-header">
        <h2>Agent chat</h2>
        <IconButton icon="close" label="Close agent chat" onClick={onClose} />
      </header>
      {chats && chats.length > 0 && (
        <div className="chat-picker">
          <select
            aria-label="Chat"
            value={chat?.threadId ?? NEW_CHAT}
            disabled={preparing}
            onChange={(event) => setChosen(event.target.value)}
          >
            {!chat && <option value={NEW_CHAT}>New chat</option>}
            {chats.map((entry) => (
              <option key={entry.threadId} value={entry.threadId}>
                {chatTitle(entry)}
                {entry.resolved ? " (resolved)" : ""}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="button"
            disabled={!chat || preparing}
            onClick={() => {
              setChosen(NEW_CHAT);
              input.current?.focus();
            }}
          >
            <Icon name="plus" />
            New chat
          </button>
        </div>
      )}
      <div className="dock-scroll chat-scroll" {...scroller}>
        <div ref={content}>
          {(loadError || history.error) && (
            <div className="notice">
              <ErrorText>{loadError || history.error}</ErrorText>
              <button
                type="button"
                className="button"
                onClick={() => {
                  if (loadError) void onReload();
                  void history.refresh();
                }}
              >
                Try again
              </button>
            </div>
          )}
          {!threads && !loadError && <p className="notice">Loading chat…</p>}
          {threads && !chat && (
            <p className="notice">
              Ask the agent to change this board. Its drawings appear on the board, and its replies
              appear here.
            </p>
          )}
          <div role="log" aria-label="Messages">
            <ol className="messages">
              {chat?.comments.map((comment) => {
                const operator = isOperator(comment);
                const link = links[comment.id];
                const job = link ? undefined : unsent[comment.id];
                const delivery = history.deliveries?.find(({ deliveryId }) => deliveryId === link);
                return (
                  <li
                    key={comment.id}
                    className="chat-message"
                    data-from={operator ? "operator" : "agent"}
                  >
                    <div className="comment-meta">
                      {!operator && <Icon name="agent" />}
                      <strong>{messageAuthor(comment)}</strong>
                      <Time value={comment.createdAt} />
                    </div>
                    <p className="comment-body">{comment.body}</p>
                    {sending === comment.id ? (
                      <div className="delivery">
                        <DeliveryStatus status="pending" />
                      </div>
                    ) : job ? (
                      <div className="delivery" data-status={job.error ? "failed" : undefined}>
                        <DeliveryStatus
                          status="failed"
                          label={job.state === "not_confirmed" ? "Not confirmed" : "Not sent"}
                        />
                        <div className="delivery-failure">
                          <p>
                            {job.error}
                            {job.state === "not_confirmed" &&
                              " The agent may already have this prompt."}
                          </p>
                          <button
                            type="button"
                            className="button"
                            disabled={!ready}
                            onClick={() => run(() => deliver(comment.body, chat, comment))}
                          >
                            <Icon name="retry" />
                            Send again
                          </button>
                        </div>
                      </div>
                    ) : (
                      delivery && (
                        <Delivery
                          delivery={delivery}
                          name={targetName(targets, delivery.targetId)}
                          onRetried={history.record}
                          refresh={history.refresh}
                        />
                      )
                    )}
                  </li>
                );
              })}
            </ol>
          </div>
        </div>
      </div>
      {jsonTargets && !jsonTargets.length ? (
        <div className="notice">
          <p>Agent chat needs a JSON target, so you can't send messages yet.</p>
          <p>
            Add a target with <code>"format": "json"</code> to <code>FEEDBACK_TARGETS_JSON</code> on
            the server, then restart it.
          </p>
          {targets && targets.length > 0 && (
            <p>The targets that are set up now only work in “Send to agent”.</p>
          )}
        </div>
      ) : (
        <form className="chat-form" onSubmit={submit}>
          <label className="field">
            <span className="sr-only">Message to the agent</span>
            <textarea
              ref={input}
              value={text}
              rows={2}
              maxLength={PROMPT_LIMIT}
              placeholder="What should the agent do?"
              aria-keyshortcuts="Control+Enter Meta+Enter"
              onChange={(event) => setText(event.target.value)}
              onKeyDown={sendShortcut}
            />
          </label>
          <TargetSelect board={board} targets={jsonTargets} target={target} onChange={setTarget} />
          <ScopeField view={view} scope={scope} onChange={setScope} />
          <ErrorText>{error}</ErrorText>
          <div className="composer-footer">
            <span className="hint">
              {selected
                ? `${selected} selected ${selected === 1 ? "element" : "elements"}`
                : "Nothing selected"}
            </span>
            <button type="submit" className="button primary" disabled={!ready || !text.trim()}>
              <Icon name="send" />
              {step || "Send"}
            </button>
          </div>
        </form>
      )}
    </aside>
  );
}

/** Keeps a scroll area at its end while it grows, unless the reader scrolled up. */
function useStickToEnd() {
  const area = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const lastTop = useRef(0);
  const [toEnd] = useState(() => () => {
    atEnd.current = true;
    area.current?.scrollTo({ top: area.current.scrollHeight });
  });

  useEffect(() => {
    if (!area.current || !content.current) return;
    // New messages, delivery states, and reopening the panel all change a size.
    const observer = new ResizeObserver(() => {
      if (atEnd.current) toEnd();
    });
    observer.observe(area.current);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, [toEnd]);

  function onScroll() {
    const element = area.current;
    if (!element) return;
    const { scrollTop, scrollHeight, clientHeight } = element;
    // Content can grow before the scroll event of `toEnd` arrives. Only moving up leaves the end.
    if (scrollHeight - scrollTop - clientHeight < 48) atEnd.current = true;
    else if (scrollTop < lastTop.current) atEnd.current = false;
    lastTop.current = scrollTop;
  }
  return { scroller: { ref: area, onScroll }, content, toEnd };
}
