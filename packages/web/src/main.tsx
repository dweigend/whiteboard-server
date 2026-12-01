import { CaptureUpdateAction, Excalidraw, FONT_FAMILY } from "@excalidraw/excalidraw";
import type { ExcalidrawElement, FileId } from "@excalidraw/excalidraw/element/types";
import type { BinaryFileData, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { type Element, sha256 } from "@whiteboard/shared";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { BoardSync, RequestError, post, request } from "./sync";
import "@excalidraw/excalidraw/index.css";
import "./style.css";

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH: string;
  }
}

window.EXCALIDRAW_ASSET_PATH = "/";
const boardId = /^\/boards\/([A-Za-z0-9_-]+)\/?$/.exec(location.pathname)?.[1] ?? "default";
const boardUrl = `/api/boards/${boardId}`;

function dataUrl(blob: Blob): Promise<BinaryFileData["dataURL"]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as BinaryFileData["dataURL"]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function hydrateFiles(api: ExcalidrawImperativeAPI, report: (error: unknown) => void) {
  const available = new Set<string>();
  const pending = new Set<string>();
  const abort = new AbortController();
  let active = 0;
  let frame = 0;
  let loaded: BinaryFileData[] = [];

  function fetchNext() {
    if (abort.signal.aborted) return;
    while (active < 6 && pending.size) {
      const fileId = pending.values().next().value;
      if (!fileId) break;
      pending.delete(fileId);
      active++;
      void request(`/api/assets/${fileId}`, { signal: abort.signal })
        .then((response) => response.blob())
        .then(async (blob) => {
          const file = {
            id: fileId as FileId,
            mimeType: blob.type as BinaryFileData["mimeType"],
            dataURL: await dataUrl(blob),
            created: Date.now(),
          };
          if (abort.signal.aborted) return;
          loaded.push(file);
          if (!frame) {
            frame = requestAnimationFrame(() => {
              frame = 0;
              api.addFiles(loaded);
              loaded = [];
            });
          }
        })
        .catch((error: unknown) => {
          available.delete(fileId);
          if (!abort.signal.aborted) report(error);
        })
        .finally(() => {
          active--;
          fetchNext();
        });
    }
  }

  return {
    add(elements: readonly ExcalidrawElement[]) {
      for (const el of elements) {
        if (el.isDeleted || el.type !== "image" || !el.fileId || available.has(el.fileId)) continue;
        available.add(el.fileId);
        if (!api.getFiles()[el.fileId]) pending.add(el.fileId);
      }
      fetchNext();
    },
    stop() {
      abort.abort();
      cancelAnimationFrame(frame);
    },
  };
}

function Board() {
  const [api, setApi] = useState<ExcalidrawImperativeAPI>();
  const [status, setStatus] = useState("Connecting…");
  const [connectionError, setConnectionError] = useState("");
  const [editError, setEditError] = useState("");
  const [signInError, setSignInError] = useState("");
  const [locked, setLocked] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const tokenInput = useRef<HTMLInputElement>(null);
  const [loginPending, setLoginPending] = useState(false);
  const sync = useRef<BoardSync | undefined>(undefined);

  useEffect(() => {
    if (!api) return;
    const report = (error: unknown) => {
      if (error instanceof RequestError && error.status === 401) {
        setConnectionError("");
        setLocked(true);
      } else {
        setConnectionError(
          error instanceof Error ? error.message : "The board could not be loaded.",
        );
      }
    };
    const files = hydrateFiles(api, (error) => connection.report(error));
    const connection = new BoardSync(
      boardUrl,
      () => {
        const elements = api.getSceneElementsIncludingDeleted();
        const { newElement, editingTextElement, resizingElement } = api.getAppState();
        const protectedIds = new Set<string>();
        for (const el of [newElement, editingTextElement, resizingElement]) {
          if (el) protectedIds.add(el.id);
        }
        for (const el of elements) {
          if (!el.isDeleted && el.type === "image" && !el.fileId) protectedIds.add(el.id);
        }
        return { elements: elements as unknown as readonly Element[], protectedIds };
      },
      (entries, changed) => {
        const elements = entries as unknown as readonly ExcalidrawElement[];
        if (changed) api.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER });
        files.add(elements);
      },
      () => setLoaded(true),
      setStatus,
      report,
      (error) =>
        setEditError(error instanceof Error ? error.message : "The edit could not be saved."),
      () => setConnectionError(""),
    );
    sync.current = connection;
    void connection.start();
    const warn = (event: BeforeUnloadEvent) => {
      if (connection.unsaved) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      connection.stop();
      files.stop();
      window.removeEventListener("beforeunload", warn);
      sync.current = undefined;
    };
  }, [api]);

  useEffect(() => {
    if (!locked) return;
    dialog.current?.showModal();
    tokenInput.current?.focus();
  }, [locked]);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const token = new FormData(form).get("token");
    setLoginPending(true);
    setSignInError("");
    try {
      await request("/api/session", post({ token }));
      form.reset();
      setStatus("Connecting…");
      setLocked(false);
      sync.current?.resume();
    } catch (error) {
      setSignInError(error instanceof Error ? error.message : "Sign-in failed.");
      form.querySelector("input")?.focus();
    } finally {
      setLoginPending(false);
    }
  }

  async function upload(file: File) {
    setEditError("");
    try {
      const response = await request("/api/assets", { method: "POST", body: file });
      const body = (await response.json()) as { sha256?: unknown };
      const parsed = sha256.safeParse(body?.sha256);
      if (!parsed.success) throw new Error("Invalid asset hash returned by server.");
      return parsed.data;
    } catch (error) {
      sync.current?.reportEdit(error);
      throw error;
    }
  }

  return (
    <main>
      <div className="board" inert={locked}>
        <output className="status">{status}</output>
        {!locked && (connectionError || editError) && (
          <div className="message" role="alert">
            {connectionError || editError}
          </div>
        )}
        <Excalidraw
          excalidrawAPI={setApi}
          initialData={{ appState: { currentItemFontFamily: FONT_FAMILY.Helvetica } }}
          theme="light"
          viewModeEnabled={!loaded || locked}
          aiEnabled={false}
          validateEmbeddable={false}
          UIOptions={{
            canvasActions: {
              loadScene: false,
              saveToActiveFile: false,
              export: false,
              clearCanvas: false,
              toggleTheme: false,
            },
          }}
          generateIdForFile={upload}
          onChange={() => sync.current?.capture()}
        />
      </div>
      {locked && (
        <dialog
          className="signin-overlay"
          ref={dialog}
          aria-labelledby="token-label"
          onCancel={(event) => event.preventDefault()}
        >
          <form className="signin" onSubmit={signIn}>
            <label id="token-label" htmlFor="token">
              Board access token
            </label>
            <input
              ref={tokenInput}
              id="token"
              name="token"
              type="password"
              autoComplete="current-password"
              required
              spellCheck={false}
              aria-describedby={signInError ? "sign-in-error" : undefined}
            />
            <button type="submit" disabled={loginPending}>
              {loginPending ? "Signing In…" : "Sign In"}
            </button>
            {signInError && (
              <p id="sign-in-error" role="alert">
                {signInError}
              </p>
            )}
          </form>
        </dialog>
      )}
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
createRoot(root).render(<Board />);
