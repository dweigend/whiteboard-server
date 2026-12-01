import type { BoardComment } from "@whiteboard/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { listComments } from "./api";
import { Canvas, type CanvasHandlers, type Editor, type View } from "./canvas";
import { ChatPanel } from "./chat-panel";
import { CommentFeed, type Thread, groupThreads } from "./comments";
import { CommentsPanel } from "./comments-panel";
import { FeedbackPanel } from "./feedback-panel";
import { Icon } from "./icons";
import { MermaidDialog } from "./mermaid-dialog";
import { CommentPins, type Point, PointPicker } from "./pins";
import { jumpTo } from "./scene";
import { RequestError, type Status } from "./sync";
import { IconButton, message, useReport } from "./ui";
import type { Workspace } from "./workspace";

export type Panel = "comments" | "chat" | "feedback";

/** Everything that belongs to one open board. Remount it to switch boards. */
export function BoardView({
  boardId,
  workspace,
  session,
  locked,
  sidebarOpen,
  panel,
  isCompact,
  onSidebar,
  onPanel,
  onEditor,
  onMissing,
  onOpenDefault,
}: {
  boardId: string;
  workspace: Workspace | undefined;
  session: number;
  locked: boolean;
  sidebarOpen: boolean;
  panel: Panel | undefined;
  isCompact: () => boolean;
  onSidebar: () => void;
  onPanel: (panel: Panel | undefined) => void;
  onEditor: (editor: Editor | undefined) => void;
  /** Must be stable, like `onEditor`, because both belong to the sync handlers. */
  onMissing: () => void;
  onOpenDefault: () => void;
}) {
  const report = useReport();
  const [editor, setEditor] = useState<Editor>();
  const [view, setView] = useState<View>({ selectedIds: [], empty: true });
  const [status, setStatus] = useState<Status>("Connecting…");
  const [revision, setRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const [missing, setMissing] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const [editError, setEditError] = useState("");
  const [comments, setComments] = useState<BoardComment[]>();
  const [commentsError, setCommentsError] = useState("");
  const [active, setActive] = useState<string>();
  const [picking, setPicking] = useState(false);
  const [point, setPoint] = useState<Point>();
  const [importing, setImporting] = useState(false);

  const feed = useMemo(() => new CommentFeed(() => listComments(boardId), setComments), [boardId]);
  const loadComments = useCallback(
    () =>
      feed.refresh().then(
        () => setCommentsError(""),
        (error: unknown) => setCommentsError(report(error)),
      ),
    [feed, report],
  );

  const handlers = useMemo<CanvasHandlers>(
    () => ({
      editor(next) {
        setEditor(next);
        onEditor(next);
      },
      view: setView,
      status: setStatus,
      revision: setRevision,
      ready: () => setReady(true),
      missing() {
        setMissing(true);
        onMissing();
      },
      connected() {
        setConnectionError("");
        // Comment events sent while the socket was closed are not replayed.
        void loadComments();
      },
      comment: (event) => feed.receive(event),
      connectionError(error) {
        if (error instanceof RequestError && error.status === 401) {
          setConnectionError("");
          report(error);
        } else {
          setConnectionError(message(error));
        }
      },
      editError: (error) => setEditError(message(error)),
      clearEditError: () => setEditError(""),
    }),
    [feed, loadComments, onEditor, onMissing, report],
  );

  const threads = useMemo(() => comments && groupThreads(comments), [comments]);
  const open = (!missing && threads?.filter(({ resolved }) => !resolved)) || [];
  const activeThread = threads?.find(({ threadId }) => threadId === active);
  const pins = panel === "comments" ? open : [];
  const shownPins = activeThread && !pins.includes(activeThread) ? [...pins, activeThread] : pins;

  const board = workspace?.boards.find(({ id }) => id === boardId);
  const project = workspace?.projects.find(({ id }) => id === board?.projectId);
  const name = board?.name ?? (missing ? "Board not found" : "Whiteboard");
  useEffect(() => {
    document.title = name === "Whiteboard" ? name : `${name} – Whiteboard`;
  }, [name]);

  const unavailable = missing || !editor || !ready;

  function showThread(thread: Thread) {
    setActive(thread.threadId);
    if (editor) jumpTo(editor.api, thread);
    // On small screens the panel covers the board. The pin opens it again.
    if (isCompact()) onPanel(undefined);
  }

  function togglePanel(next: Panel) {
    setActive(undefined);
    onPanel(panel === next ? undefined : next);
  }

  const cancelPicking = useCallback(() => setPicking(false), []);

  return (
    <div className="board" data-picking={picking || undefined}>
      <header className="topbar">
        <IconButton
          icon="sidebar"
          label={sidebarOpen ? "Hide boards" : "Show boards"}
          aria-expanded={sidebarOpen}
          onClick={onSidebar}
        />
        <div className="board-title">
          {project && <span className="board-project">{project.name}</span>}
          <h1>{name}</h1>
          {board && board.archivedAt !== null && <span className="tag">Archived</span>}
        </div>
        <output className="status" data-status={missing ? undefined : status}>
          {missing ? "Unavailable" : status}
        </output>
        <div className="topbar-actions">
          <button
            type="button"
            className="button quiet"
            aria-label="Import Mermaid diagram"
            title="Import Mermaid diagram"
            disabled={unavailable}
            onClick={() => setImporting(true)}
          >
            <Icon name="diagram" />
            <span className="label">Mermaid</span>
          </button>
          <button
            type="button"
            className="button quiet"
            aria-label={`Comments, ${open.length} open`}
            title="Comments"
            aria-expanded={panel === "comments" && !missing}
            disabled={missing}
            onClick={() => togglePanel("comments")}
          >
            <Icon name="comment" />
            <span className="label">Comments</span>
            {open.length > 0 && <span className="count">{open.length}</span>}
          </button>
          <button
            type="button"
            className="button quiet"
            aria-label="Agent chat"
            title="Agent chat"
            aria-expanded={panel === "chat" && !missing}
            disabled={missing}
            onClick={() => togglePanel("chat")}
          >
            <Icon name="agent" />
            <span className="label">Agent chat</span>
          </button>
          <button
            type="button"
            className="button primary"
            aria-label="Send to agent"
            title="Send to agent"
            aria-expanded={panel === "feedback" && !missing}
            disabled={missing}
            onClick={() => togglePanel("feedback")}
          >
            <Icon name="send" />
            <span className="label">Send to agent</span>
          </button>
        </div>
      </header>
      {!locked && !missing && (connectionError || editError) && (
        <div className="message" role="alert">
          <span>{connectionError || editError}</span>
          {!connectionError && (
            <IconButton icon="close" label="Dismiss message" onClick={() => setEditError("")} />
          )}
        </div>
      )}
      <div className="workspace">
        <section className="stage" aria-label="Canvas">
          <Canvas boardId={boardId} readOnly={!ready || locked || missing} handlers={handlers} />
          {editor && !missing && (
            <CommentPins
              api={editor.api}
              threads={shownPins}
              active={active}
              draft={point}
              onSelect={(thread) => {
                setActive(thread.threadId);
                onPanel("comments");
              }}
            />
          )}
          {editor && picking && (
            <PointPicker
              api={editor.api}
              onPick={(next) => {
                setPoint(next);
                setPicking(false);
              }}
              onCancel={cancelPicking}
            />
          )}
          {!ready && !missing && !connectionError && !locked && (
            <p className="stage-loading">Loading board…</p>
          )}
          {missing && (
            <div className="stage-missing" role="alert">
              <h2>This board isn't available</h2>
              <p>It may have been deleted, or the link may be wrong.</p>
              <button type="button" className="button primary" onClick={onOpenDefault}>
                Open the default board
              </button>
            </div>
          )}
        </section>
        <CommentsPanel
          hidden={panel !== "comments" || missing}
          boardId={boardId}
          editor={editor}
          view={view}
          threads={threads}
          error={commentsError}
          active={active}
          point={point}
          onActivate={showThread}
          onPickPoint={() => setPicking(true)}
          onClearPoint={(sent) =>
            setPoint((current) => (sent && current !== sent ? current : undefined))
          }
          onEvent={(event) => feed.receive(event)}
          onReload={loadComments}
          onClose={() => togglePanel("comments")}
        />
        <ChatPanel
          hidden={panel !== "chat" || missing}
          session={session}
          boardId={boardId}
          board={board}
          targets={workspace?.targets}
          editor={editor}
          view={view}
          threads={threads}
          error={commentsError}
          onEvent={(event) => feed.receive(event)}
          onReload={loadComments}
          onClose={() => togglePanel("chat")}
        />
        <FeedbackPanel
          hidden={panel !== "feedback" || missing}
          session={session}
          boardId={boardId}
          board={board}
          targets={workspace?.targets}
          editor={editor}
          view={view}
          revision={revision}
          threads={threads}
          onClose={() => togglePanel("feedback")}
        />
      </div>
      {importing && editor && (
        <MermaidDialog boardId={boardId} editor={editor} onClose={() => setImporting(false)} />
      )}
    </div>
  );
}
