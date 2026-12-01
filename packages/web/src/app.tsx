import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { BoardView, type Panel } from "./board-view";
import type { Editor } from "./canvas";
import { useBoardRoute } from "./route";
import { Sidebar } from "./sidebar";
import { RequestError, post, request } from "./sync";
import { Dialog, ReportContext, message, useStored } from "./ui";
import { useWorkspace } from "./workspace";

// Below this width, side panels cover the canvas instead of resizing it.
const compact = matchMedia("(max-width: 1099px)");
// Excalidraw needs 730px for its desktop layout. Both panels fit beside that from here on.
const roomy = matchMedia("(min-width: 1370px)");
const isCompact = () => compact.matches;

export function App() {
  const [locked, setLocked] = useState(false);
  const [session, setSession] = useState(0);
  const [switching, setSwitching] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState<(leave: boolean) => void>();
  const [savedSidebar, setSavedSidebar] = useStored("sidebar", false);
  const [sidebarOpen, setSidebarOpen] = useState(savedSidebar && !isCompact());
  const [panel, setPanel] = useState<Panel>();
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
  const { refresh } = workspace;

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

  useEffect(() => {
    const onChange = () => {
      if (!roomy.matches && panel) setSidebarOpen(false);
    };
    roomy.addEventListener("change", onChange);
    return () => roomy.removeEventListener("change", onChange);
  }, [panel]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new session reloads the workspace
  useEffect(() => {
    if (session) void refresh();
  }, [session]);

  function toggleSidebar() {
    const open = !sidebarOpen;
    setSidebarOpen(open);
    if (!isCompact()) setSavedSidebar(open);
    if (!open) return;
    if (!roomy.matches) setPanel(undefined);
    void refresh();
  }

  function showPanel(next: Panel | undefined) {
    setPanel(next);
    if (next && !roomy.matches) setSidebarOpen(false);
  }

  async function openBoard(id: string, force = false) {
    const opened = await changeBoard(id, force);
    if (opened && isCompact()) setSidebarOpen(false);
    return opened;
  }

  // Searching replaces `refresh`. The sync handlers need a callback that never changes.
  const latestRefresh = useRef(refresh);
  useEffect(() => {
    latestRefresh.current = refresh;
  }, [refresh]);
  const onMissing = useCallback(() => void latestRefresh.current(), []);

  const setEditor = useCallback((next: Editor | undefined) => {
    editor.current = next;
  }, []);

  return (
    <ReportContext value={report}>
      <main className="shell" inert={locked}>
        <Sidebar
          hidden={!sidebarOpen}
          workspace={workspace}
          boardId={boardId}
          onOpen={openBoard}
          onClose={() => isCompact() && setSidebarOpen(false)}
        />
        <div className="board-frame" inert={switching}>
          <BoardView
            key={boardId}
            boardId={boardId}
            workspace={workspace.data}
            session={session}
            locked={locked}
            sidebarOpen={sidebarOpen}
            panel={panel}
            isCompact={isCompact}
            onSidebar={toggleSidebar}
            onPanel={showPanel}
            onEditor={setEditor}
            onMissing={onMissing}
            onOpenDefault={() => openBoard("default", true)}
          />
        </div>
      </main>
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
