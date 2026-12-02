import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { getCapabilities } from "./api";
import { BoardView } from "./board-view";
import type { Editor, Theme } from "./canvas";
import { outbox } from "./outbox";
import { useBoardRoute } from "./route";
import { Sidebar } from "./sidebar";
import { RequestError, post, request } from "./sync";
import { Dialog, ReportContext, message, useEscape, useStored } from "./ui";
import { ServerTranscribeContext } from "./voice";
import { useWorkspace } from "./workspace";

export function App() {
  const [serverTranscribe, setServerTranscribe] = useState(false);
  const [locked, setLocked] = useState(false);
  const [session, setSession] = useState(0);
  const [switching, setSwitching] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState<(leave: boolean) => void>();
  const [boardsOpen, setBoardsOpen] = useState(false);
  const [theme, setTheme] = useStored<Theme>("theme", "light");
  const editor = useRef<Editor | undefined>(undefined);
  const signedOut = useRef(false);

  const report = useCallback((error: unknown) => {
    if (!(error instanceof RequestError && error.status === 401)) return message(error);
    if (!signedOut.current) {
      signedOut.current = true;
      setLocked(true);
      // Any request can discover an expired session. Synchronization has to pause too.
      editor.current?.sync.report(error);
    }
    return "";
  }, []);

  const workspace = useWorkspace(report);
  const { refresh, receive } = workspace;

  const leave = useCallback(async () => {
    const current = editor.current;
    if (!current) return true;
    // Removing focus commits text that is still being edited.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setSwitching(true);
    try {
      if (await current.sync.flush()) return true;
      return await new Promise<boolean>((resolve) => {
        setConfirmLeave(() => (allowed: boolean) => {
          setConfirmLeave(undefined);
          resolve(allowed);
        });
      });
    } finally {
      setSwitching(false);
    }
  }, []);
  const [boardId, changeBoard] = useBoardRoute(leave);

  // biome-ignore lint/correctness/useExhaustiveDependencies: signing in can change the available capabilities
  useEffect(() => {
    const controller = new AbortController();
    void getCapabilities(controller.signal).then(
      ({ transcribe }) => {
        if (!controller.signal.aborted) setServerTranscribe(transcribe);
      },
      () => {
        if (!controller.signal.aborted) setServerTranscribe(false);
      },
    );
    return () => controller.abort();
  }, [session]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    // Board edits have their own warning. Tasks that aren't saved yet need one too.
    const warn = (event: BeforeUnloadEvent) => {
      if (!outbox.get().length) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new session reloads the workspace
  useEffect(() => {
    if (session) void refresh();
  }, [session]);

  function toggleBoards() {
    setBoardsOpen(!boardsOpen);
    if (!boardsOpen) void refresh();
  }
  const closeBoards = useCallback(() => setBoardsOpen(false), []);

  useEscape(boardsOpen, closeBoards);

  // Searching replaces `refresh`. The sync handlers need a callback that never changes.
  const latestRefresh = useRef(refresh);
  useEffect(() => {
    latestRefresh.current = refresh;
  }, [refresh]);
  const refreshLatest = useCallback(() => latestRefresh.current(), []);

  const setEditor = useCallback((next: Editor | undefined) => {
    editor.current = next;
  }, []);

  return (
    <ReportContext value={report}>
      <ServerTranscribeContext value={serverTranscribe}>
        <main className="shell" inert={locked}>
          <div className="board-frame" inert={switching}>
            <BoardView
              key={boardId}
              boardId={boardId}
              workspace={workspace.data}
              workspaceError={workspace.error}
              session={session}
              locked={locked}
              theme={theme}
              boardsOpen={boardsOpen}
              switching={switching}
              onTheme={() => setTheme(theme === "dark" ? "light" : "dark")}
              onBoards={toggleBoards}
              onCloseBoards={closeBoards}
              onEditor={setEditor}
              onRefresh={refreshLatest}
              onAgent={receive}
              onOpenDefault={() => changeBoard("default", true)}
            />
          </div>
          <Sidebar
            hidden={!boardsOpen}
            workspace={workspace}
            boardId={boardId}
            onOpen={changeBoard}
            onClose={closeBoards}
          />
        </main>
      </ServerTranscribeContext>
      {confirmLeave && (
        <Dialog title="Leave without saving?" onClose={() => confirmLeave(false)}>
          <p>The server hasn't saved your latest changes. If you leave now, they will be lost.</p>
          <footer className="dialog-actions">
            <button type="button" className="button" onClick={() => confirmLeave(false)}>
              Stay on this board
            </button>
            <button type="button" className="button danger" onClick={() => confirmLeave(true)}>
              Discard and leave
            </button>
          </footer>
        </Dialog>
      )}
      {locked && (
        <SignIn
          onSignedIn={() => {
            signedOut.current = false;
            setLocked(false);
            setSession((count) => count + 1);
            editor.current?.sync.resume();
          }}
        />
      )}
    </ReportContext>
  );
}

function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const tokenInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  useEffect(() => {
    dialog.current?.showModal();
    tokenInput.current?.focus();
  }, []);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = new FormData(event.currentTarget).get("token");
    setPending(true);
    setError("");
    try {
      await request("/api/session", post({ token }));
      onSignedIn();
    } catch (failure) {
      setError(message(failure));
      setPending(false);
      tokenInput.current?.focus();
    }
  }

  return (
    <dialog
      className="dialog signin-overlay"
      ref={dialog}
      aria-labelledby="token-label"
      onCancel={(event) => event.preventDefault()}
      // Browsers let a repeated Escape close a dialog even when cancel is prevented.
      onClose={() => dialog.current?.showModal()}
    >
      <form className="dialog-form" onSubmit={signIn}>
        <label className="field" htmlFor="token">
          <span id="token-label">Board access token</span>
          <input
            ref={tokenInput}
            id="token"
            name="token"
            type="password"
            autoComplete="current-password"
            required
            spellCheck={false}
            aria-describedby={error ? "sign-in-error" : undefined}
          />
        </label>
        {error && (
          <p id="sign-in-error" className="error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="button primary wide" disabled={pending}>
          {pending ? "Signing In…" : "Sign In"}
        </button>
      </form>
    </dialog>
  );
}
