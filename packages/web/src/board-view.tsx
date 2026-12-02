import {
  CaptureUpdateAction,
  convertToExcalidrawElements,
  viewportCoordsToSceneCoords,
} from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { AgentSession, BoardAgentEvent, BoardComment } from "@whiteboard/shared";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listComments, updateBoard } from "./api";
import { Canvas, type CanvasHandlers, type Editor, type Theme, type View } from "./canvas";
import { type Chrome, ChromeContext } from "./chrome";
import { type ScenePoint, createCollector, watchCollector } from "./collector";
import { CommentFeed, groupPins, isPending } from "./comments";
import { dispatches as dispatchStore, sending as sendingStore } from "./dispatch";
import { focusCanvas, useScene } from "./floating";
import { Icon } from "./icons";
import { LibraryPanel } from "./library-panel";
import { Composer, Placement, useBoardShortcut } from "./magic-pen";
import { type TaskContext, handOff, outbox, submitTask } from "./outbox";
import { DraftCard, PinCard } from "./pin-card";
import { Pins } from "./pins";
import { Queue } from "./queue";
import { ReferenceFrame } from "./reference-frame";
import { type Target, jumpTo, selectionTarget, targetPoint } from "./scene";
import { useStore } from "./store";
import { RequestError, type Status } from "./sync";
import { IconButton, message, useEscape, useReport, useStored } from "./ui";
import type { Workspace } from "./workspace";

/** Only one of these covers the board at a time. */
type Open =
  | { type: "placing" }
  | { type: "composer"; target: Target }
  | { type: "pin"; id: string }
  | { type: "queue" };

/** Everything that belongs to one open board. Remount it to switch boards. */
export function BoardView({
  boardId,
  workspace,
  workspaceError,
  session,
  locked,
  theme,
  boardsOpen,
  switching,
  onTheme,
  onBoards,
  onCloseBoards,
  onEditor,
  onRefresh,
  onAgent,
  onOpenDefault,
}: {
  boardId: string;
  workspace: Workspace | undefined;
  workspaceError: string;
  session: number;
  locked: boolean;
  theme: Theme;
  boardsOpen: boolean;
  switching: boolean;
  onTheme: () => void;
  onBoards: () => void;
  onCloseBoards: () => void;
  onEditor: (editor: Editor | undefined) => void;
  /** Must be stable, like `onEditor` and `onAgent`, because they belong to the sync handlers. */
  onRefresh: () => Promise<void>;
  onAgent: (event: BoardAgentEvent) => void;
  onOpenDefault: () => void;
}) {
  const report = useReport();
  const [editor, setEditor] = useState<Editor>();
  const [view, setView] = useState<View>({
    selectedIds: [],
    zen: false,
    grid: false,
    help: false,
  });
  const [status, setStatus] = useState<Status>("Connecting…");
  const [ready, setReady] = useState(false);
  const [missing, setMissing] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const [editError, setEditError] = useState("");
  const [comments, setComments] = useState<BoardComment[]>();
  const [commentsError, setCommentsError] = useState("");
  const [open, setOpen] = useState<Open>();
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [placingMark, setPlacingMark] = useState(false);
  const [mark, setMark] = useState<ScenePoint>();
  const layout = useRef<{ mark?: ScenePoint; viewport?: ScenePoint; slotIndex: number }>({
    slotIndex: 0,
  });
  const [hideDone, setHideDone] = useStored("hide-done", false);
  const dispatches = useStore(dispatchStore);
  const sending = useStore(sendingStore);
  const allDrafts = useStore(outbox);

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
      ready: () => setReady(true),
      missing() {
        setMissing(true);
        void onRefresh();
      },
      connected() {
        setConnectionError("");
        // Comment and agent events sent while the socket was closed are not replayed.
        void loadComments();
        void onRefresh();
      },
      comment: (event) => feed.receive(event),
      agent: onAgent,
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
    [feed, loadComments, onAgent, onEditor, onRefresh, report],
  );

  const pins = useMemo(() => comments && groupPins(comments), [comments]);
  const drafts = useMemo(
    () => allDrafts.filter((draft) => draft.boardId === boardId),
    [allDrafts, boardId],
  );
  const board = workspace?.boards.find(({ id }) => id === boardId);
  const agent = workspace?.agents.find(({ id }) => id === board?.agentId);
  const name = board?.name ?? (missing ? "Board not found" : "Whiteboard");
  useEffect(() => {
    document.title = name === "Whiteboard" ? name : `${name} – Whiteboard`;
  }, [name]);

  const enabled = ready && !locked && !missing && editor !== undefined;
  const collectorEnabled = enabled && !switching;
  const boardTitle = useRef(name);
  useLayoutEffect(() => {
    boardTitle.current = name;
  }, [name]);
  useLayoutEffect(() => {
    if (!editor || !collectorEnabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const collect = createCollector(
      editor.api,
      { CaptureUpdateAction, convertToExcalidrawElements, viewportCoordsToSceneCoords },
      layout.current,
      signal,
    );
    watchCollector(
      editor.api,
      collect,
      () => ({
        boardId,
        boardTitle: boardTitle.current,
        hasInsertionMark: Boolean(layout.current.mark),
      }),
      signal,
    );
    return () => controller.abort();
  }, [boardId, collectorEnabled, editor]);

  const context: TaskContext | undefined = editor && {
    boardId,
    board,
    targets: workspace?.targets,
    agents: workspace?.agents,
    editor,
    report,
    onCreated: (comment) => feed.receive({ type: "comment:created", boardId, comment }),
  };
  const openId = open?.type === "pin" ? open.id : undefined;
  const openPin = pins?.find(({ id }) => id === openId);
  const openDraft = drafts.find(({ id }) => id === openId);
  const shownPins = pins?.filter(
    ({ id, status }) => !hideDone || status !== "done" || id === openId,
  );
  const armed = open?.type === "placing" || open?.type === "composer";
  // An open pin can be deleted elsewhere, which closes its card.
  const covered = armed || open?.type === "queue" || openPin || openDraft;

  const close = useCallback(() => {
    setOpen(undefined);
    focusCanvas();
  }, []);

  function show(next: Open) {
    onCloseBoards();
    setPlacingMark(false);
    setOpen(next);
  }

  function toggleMagicPen() {
    if (!editor || armed) return close();
    const target = selectionTarget(editor.api.getSceneElements(), view.selectedIds);
    show(target ? { type: "composer", target } : { type: "placing" });
  }
  useBoardShortcut("m", enabled, toggleMagicPen);

  function changeMark(point: ScenePoint | undefined) {
    Object.assign(layout.current, { mark: point, viewport: undefined, slotIndex: 0 });
    setMark(point);
    setPlacingMark(false);
    focusCanvas();
  }

  function cancelMark() {
    setPlacingMark(false);
    focusCanvas();
  }

  function toggleMark() {
    if (placingMark) return cancelMark();
    if (mark) return changeMark(undefined);
    onCloseBoards();
    setOpen(undefined);
    setPlacingMark(true);
    focusCanvas();
  }
  useBoardShortcut("i", collectorEnabled, toggleMark);
  useEscape(placingMark, cancelMark);

  // Excalidraw focuses the links in its help dialog, which are hidden here. The focus stays
  // outside, where the dialog doesn't see Escape.
  useEscape(view.help, () => editor?.api.updateScene({ appState: { openDialog: null } }));

  function select(id: string) {
    show({ type: "pin", id });
  }

  function submit(body: string, target: Target) {
    if (context) submitTask(context, body, target);
    close();
  }

  async function assign(next: AgentSession | null) {
    if (!context) return;
    const tasks = pins ?? groupPins(await listComments(boardId));
    await updateBoard(boardId, { agentId: next?.id ?? null });
    // The server names the agent of the board in the envelope, so this comes second.
    if (next) void handOff(context, next, tasks);
    // Live events can be older or newer than this response, so load the current state.
    await onRefresh();
  }

  const frameId = view.selectedIds.length === 1 ? view.selectedIds[0] : undefined;
  const chrome: Chrome = {
    disabled: !enabled,
    armed,
    queueOpen: open?.type === "queue",
    libraryOpen,
    marking: placingMark || Boolean(mark),
    onInsertionMark: toggleMark,
    pending: missing ? 0 : (pins?.filter(isPending).length ?? 0) + drafts.length,
    working: pins?.some(({ status }) => status === "working") ?? false,
    grid: view.grid,
    theme,
    onMagicPen: toggleMagicPen,
    onQueue: () => (open?.type === "queue" ? close() : show({ type: "queue" })),
    onLibrary() {
      onCloseBoards();
      setLibraryOpen(!libraryOpen);
    },
    onGrid: () => editor?.api.updateScene({ appState: { gridModeEnabled: !view.grid } }),
    onTheme,
  };

  return (
    <ChromeContext value={chrome}>
      <section
        className="stage"
        aria-label="Canvas"
        data-zen={view.zen || undefined}
        onPointerDownCapture={(event) => {
          // Drawing matters more than an open card, and text in a card is kept. The composer
          // stays, because moving the board around can be part of writing a task.
          if (!(event.target instanceof HTMLCanvasElement)) return;
          onCloseBoards();
          if (open?.type === "queue" || open?.type === "pin") setOpen(undefined);
        }}
      >
        <h1 className="sr-only">{name}</h1>
        <Canvas
          boardId={boardId}
          readOnly={!ready || locked || missing}
          theme={theme}
          handlers={handlers}
        />
        {editor && mark && <InsertionMark api={editor.api} mark={mark} />}
        {editor && collectorEnabled && placingMark && (
          <>
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: clicking the canvas picks an exact coordinate. */}
            <div
              className="placement"
              onClick={(event) =>
                changeMark(viewportCoordsToSceneCoords(event, editor.api.getAppState()))
              }
            />
            <output className="surface placement-hint insertion-hint">
              Click canvas to set insertion mark
            </output>
          </>
        )}
        <div className="switcher-slot">
          <button
            type="button"
            className="switcher"
            aria-label={`${boardsOpen ? "Hide" : "Show"} boards, current board: ${name}`}
            title={missing ? "Unavailable" : `${name} — ${status}`}
            aria-expanded={boardsOpen}
            onClick={onBoards}
          >
            <span className="dot" data-status={missing ? undefined : status} />
            <span className="switcher-name">{name}</span>
            {board && board.archivedAt !== null && <span className="tag">Archived</span>}
            <Icon name="chevron" />
          </button>
          <output className="status sr-only">{missing ? "Unavailable" : status}</output>
        </div>
        {!locked && !missing && (connectionError || editError) && (
          <div className="message" role="alert">
            <span>{connectionError || editError}</span>
            {!connectionError && (
              <IconButton icon="close" label="Dismiss message" onClick={() => setEditError("")} />
            )}
          </div>
        )}
        {editor && !missing && (
          <Pins
            api={editor.api}
            pins={shownPins ?? []}
            drafts={drafts}
            dispatches={dispatches}
            sending={sending}
            agentId={board?.agentId}
            active={openId}
            composing={
              open?.type === "composer"
                ? targetPoint(editor.api.getSceneElements(), open.target)
                : undefined
            }
            onSelect={select}
          />
        )}
        {enabled && context && (
          <>
            {frameId && !covered && !view.zen && (
              <ReferenceFrame key={frameId} api={editor.api} frameId={frameId} />
            )}
            {libraryOpen && (
              <LibraryPanel
                editor={editor}
                selectedIds={view.selectedIds}
                theme={theme}
                session={session}
                onInserted={() => {
                  // On a phone, the panel covers the result.
                  if (matchMedia("(max-width: 729px)").matches) setLibraryOpen(false);
                  focusCanvas();
                }}
                onClose={() => {
                  setLibraryOpen(false);
                  focusCanvas();
                }}
              />
            )}
            {open?.type === "placing" && (
              <Placement
                api={editor.api}
                onPlace={(target) => setOpen({ type: "composer", target })}
                onCancel={close}
              />
            )}
            {open?.type === "composer" && (
              <Composer
                api={editor.api}
                boardId={boardId}
                agent={agent}
                target={open.target}
                onSubmit={(body) => submit(body, open.target)}
                onClose={close}
              />
            )}
            {open?.type === "queue" && (
              <Queue
                context={context}
                pins={pins}
                drafts={drafts}
                dispatches={dispatches}
                sending={sending}
                error={commentsError}
                workspaceError={workspaceError}
                hideDone={hideDone}
                onHideDone={setHideDone}
                onSelect={(id) => {
                  const pin = pins?.find((entry) => entry.id === id);
                  if (pin) jumpTo(editor.api, pin.anchor, pin.orphaned);
                  select(id);
                }}
                onAsk={(body) => submit(body, { type: "board" })}
                onReload={loadComments}
                onAssign={assign}
                onRefresh={onRefresh}
                onClose={close}
              />
            )}
            {openPin && (
              <PinCard
                key={openPin.id}
                context={context}
                pin={openPin}
                dispatches={dispatches}
                sending={sending}
                onDeleted={({ id }) => {
                  const comment = comments?.find((entry) => entry.id === id);
                  if (comment) feed.receive({ type: "comment:deleted", boardId, comment });
                }}
                onReload={loadComments}
                onClose={close}
              />
            )}
            {openDraft && (
              <DraftCard key={openDraft.id} context={context} draft={openDraft} onClose={close} />
            )}
          </>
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
    </ChromeContext>
  );
}

function InsertionMark({ api, mark }: { api: ExcalidrawImperativeAPI; mark: ScenePoint }) {
  const { toScreen } = useScene(api);
  const { x, y } = toScreen(mark);
  return (
    <div className="insertion-layer" aria-hidden="true">
      <span className="insertion-mark" style={{ left: x, top: y }}>
        <Icon name="target" />
      </span>
    </div>
  );
}
