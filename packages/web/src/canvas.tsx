import { CaptureUpdateAction, Excalidraw, FONT_FAMILY } from "@excalidraw/excalidraw";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { AppState, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { Element } from "@whiteboard/shared";
import { memo, useEffect, useRef, useState } from "react";
import { boardApi, uploadAsset } from "./api";
import { CanvasMenu, TopRight } from "./chrome";
import { hydrateFiles } from "./files";
import { BoardSync, type SyncHandlers } from "./sync";

export type Editor = {
  api: ExcalidrawImperativeAPI;
  sync: BoardSync;
  /** Loads the images that these elements use. */
  loadFiles: (elements: readonly ExcalidrawElement[]) => void;
};
export type View = { selectedIds: string[]; zen: boolean; grid: boolean; help: boolean };
export type Theme = "light" | "dark";
export type CanvasHandlers = Omit<SyncHandlers, "read" | "apply"> & {
  editor: (editor: Editor | undefined) => void;
  view: (view: View) => void;
  clearEditError: () => void;
};

const initialData = { appState: { currentItemFontFamily: FONT_FAMILY.Helvetica } };
const uiOptions = {
  canvasActions: {
    loadScene: false,
    saveToActiveFile: false,
    export: false,
    clearCanvas: false,
    toggleTheme: false,
  },
} as const;
const renderTopRight = () => <TopRight />;

/** `handlers` must be stable. Changing it restarts synchronization. */
export const Canvas = memo(function Canvas({
  boardId,
  readOnly,
  theme,
  handlers,
}: {
  boardId: string;
  readOnly: boolean;
  theme: Theme;
  handlers: CanvasHandlers;
}) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI>();
  const sync = useRef<BoardSync | undefined>(undefined);
  const lastView = useRef("");

  useEffect(() => {
    if (!api) return;
    const files = hydrateFiles(api, (error) => connection.report(error));
    const connection = new BoardSync(boardApi(boardId), {
      ...handlers,
      ready() {
        // Content can be far from the origin, where an empty editor starts.
        const elements = api.getSceneElements();
        if (elements.length) api.scrollToContent(elements, { fitToContent: true });
        handlers.ready();
      },
      read() {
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
      apply(entries, changed) {
        const elements = entries as unknown as readonly ExcalidrawElement[];
        if (changed) api.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER });
        files.add(elements);
      },
    });
    sync.current = connection;
    handlers.editor({ api, sync: connection, loadFiles: files.add });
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
      handlers.editor(undefined);
    };
  }, [api, boardId, handlers]);

  async function upload(file: File) {
    handlers.clearEditError();
    try {
      return await uploadAsset(file);
    } catch (error) {
      sync.current?.reportEdit(error);
      throw error;
    }
  }

  function onChange(
    elements: readonly ExcalidrawElement[],
    { selectedElementIds, zenModeEnabled, gridModeEnabled, openDialog }: AppState,
  ) {
    sync.current?.capture();
    const selected = Object.keys(selectedElementIds).filter((id) => selectedElementIds[id]);
    const live = selected.length
      ? new Set(elements.filter((el) => !el.isDeleted).map((el) => el.id))
      : undefined;
    const view = {
      selectedIds: selected.filter((id) => live?.has(id)),
      zen: zenModeEnabled,
      grid: gridModeEnabled,
      help: openDialog?.name === "help",
    };
    const key = JSON.stringify(view);
    if (key === lastView.current) return;
    lastView.current = key;
    handlers.view(view);
  }

  return (
    <Excalidraw
      excalidrawAPI={setApi}
      initialData={initialData}
      theme={theme}
      viewModeEnabled={readOnly}
      aiEnabled={false}
      validateEmbeddable={false}
      UIOptions={uiOptions}
      generateIdForFile={upload}
      onChange={onChange}
      renderTopRightUI={renderTopRight}
    >
      <CanvasMenu />
    </Excalidraw>
  );
});
