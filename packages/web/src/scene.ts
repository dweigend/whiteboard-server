import { CaptureUpdateAction, exportToBlob, getCommonBounds } from "@excalidraw/excalidraw";
import type { NonDeletedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { type CommentAnchor, FEEDBACK_PNG_LIMIT } from "@whiteboard/shared";
import type { Thread } from "./comments";

/** Space around a screenshot, in board units. */
export const SCREENSHOT_PADDING = 24;

type Elements = readonly NonDeletedExcalidrawElement[];

const typeNames: Partial<Record<NonDeletedExcalidrawElement["type"], string>> = {
  freedraw: "Drawing",
  magicframe: "Frame",
  embeddable: "Embed",
  iframe: "Embed",
};

export function describeElement(elements: Elements, id: string) {
  const el = elements.find((entry) => entry.id === id);
  if (!el) return;
  const label = elements.find((entry) => entry.type === "text" && entry.containerId === id);
  const text =
    label?.type === "text"
      ? label.originalText
      : el.type === "text"
        ? el.originalText
        : el.type === "frame" || el.type === "magicframe"
          ? el.name
          : null;
  const type = typeNames[el.type] ?? el.type.charAt(0).toUpperCase() + el.type.slice(1);
  const name = text?.replace(/\s+/g, " ").trim();
  return name ? `${type} “${name}”` : type;
}

export function anchorLabel(elements: Elements, anchor: CommentAnchor, orphaned: boolean) {
  switch (anchor.type) {
    case "board":
      return "Whole board";
    case "point":
      return "Point on the board";
    case "element":
      return orphaned
        ? "Last known position"
        : (describeElement(elements, anchor.elementId) ?? "Element");
  }
}

/** The scene position that marks an anchor. Board comments have none. */
export function anchorPoint(elements: Elements, { anchor, orphaned }: Omit<Thread, "comments">) {
  if (anchor.type === "board") return;
  if (anchor.type === "element" && !orphaned) {
    const el = elements.find((entry) => entry.id === anchor.elementId);
    if (el) {
      const [, top, right] = getCommonBounds([el]);
      return { x: right, y: top };
    }
  }
  return { x: anchor.x, y: anchor.y };
}

export function jumpTo(api: ExcalidrawImperativeAPI, thread: Thread) {
  const { anchor, orphaned } = thread;
  if (anchor.type === "board") return;
  const el =
    anchor.type === "element" && !orphaned
      ? api.getSceneElements().find((entry) => entry.id === anchor.elementId)
      : undefined;
  if (el) {
    api.updateScene({
      appState: { selectedElementIds: { [el.id]: true } },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    api.scrollToContent(el, { fitToContent: true, animate: !reduced, duration: 250 });
    return;
  }
  const { width, height, zoom } = api.getAppState();
  api.updateScene({
    appState: {
      scrollX: width / 2 / zoom.value - anchor.x,
      scrollY: height / 2 / zoom.value - anchor.y,
      selectedElementIds: {},
    },
    captureUpdate: CaptureUpdateAction.NEVER,
  });
}

async function imagesLoaded(api: ExcalidrawImperativeAPI, elements: Elements) {
  const cutoff = Date.now() + 5000;
  const missing = () => {
    const files = api.getFiles();
    return elements.some((el) => el.type === "image" && el.fileId && !files[el.fileId]);
  };
  while (missing()) {
    if (Date.now() > cutoff) {
      throw new Error(
        "Some images are still loading. Try again in a moment, or send without a screenshot.",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Reads the size from the header, which every PNG starts with. */
export async function pngSize(image: Blob) {
  const header = new DataView(await image.slice(16, 24).arrayBuffer());
  return { pixelWidth: header.getUint32(0), pixelHeight: header.getUint32(4) };
}

/** Renders the board, or only the selected elements with their labels and frame contents. */
export async function screenshot(api: ExcalidrawImperativeAPI, selection?: readonly string[]) {
  const ids = selection && new Set(selection);
  const elements = api
    .getSceneElements()
    .filter(
      (el) =>
        !ids ||
        ids.has(el.id) ||
        (el.frameId && ids.has(el.frameId)) ||
        (el.type === "text" && el.containerId && ids.has(el.containerId)),
    );
  if (!elements.length) return;
  await imagesLoaded(api, elements);
  const { viewBackgroundColor } = api.getAppState();
  for (const limit of [4096, 2560, 1600]) {
    const blob: Blob = await exportToBlob({
      elements,
      files: api.getFiles(),
      appState: { exportBackground: true, viewBackgroundColor },
      exportPadding: SCREENSHOT_PADDING,
      mimeType: "image/png",
      getDimensions(width: number, height: number) {
        const scale = Math.min(2, limit / Math.max(width, height));
        return { width: width * scale, height: height * scale, scale };
      },
    });
    if (blob.size <= FEEDBACK_PNG_LIMIT) return blob;
  }
  throw new Error("The screenshot is larger than 10 MB. Select fewer elements.");
}
