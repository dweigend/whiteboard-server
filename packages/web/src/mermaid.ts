import {
  CaptureUpdateAction,
  FONT_FAMILY,
  convertToExcalidrawElements,
  exportToCanvas,
  getCommonBounds,
} from "@excalidraw/excalidraw";
import type { FileId, NonDeletedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { BinaryFileData, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { element } from "@whiteboard/shared";
import { uploadAsset } from "./api";

export type Diagram = { elements: NonDeletedExcalidrawElement[]; files: BinaryFileData[] };

const font = { fontFamily: FONT_FAMILY.Helvetica };

export async function convertMermaid(definition: string): Promise<Diagram> {
  const { parseMermaidToExcalidraw } = await import("@excalidraw/mermaid-to-excalidraw");
  const parsed = await parseMermaidToExcalidraw(definition);
  // Match the board's default font. Skeleton labels carry their own text settings.
  const skeletons = parsed.elements.map((el) => ({
    ...el,
    ...(el.type === "text" ? font : {}),
    ...("label" in el && el.label ? { label: { ...el.label, ...font } } : {}),
  })) as typeof parsed.elements;
  const elements = convertToExcalidrawElements(skeletons, {
    regenerateIds: true,
  }) as NonDeletedExcalidrawElement[];
  if (!elements.length) throw new Error("This diagram has nothing to insert.");
  return { elements, files: Object.values(parsed.files ?? {}) };
}

export function previewDiagram({ elements, files }: Diagram): Promise<HTMLCanvasElement> {
  return exportToCanvas({
    elements,
    files: Object.fromEntries(files.map((file) => [file.id, file])),
    appState: { exportBackground: false },
    exportPadding: 16,
    getDimensions(width: number, height: number) {
      const scale = Math.min(2, 1600 / Math.max(width, height));
      return { width: width * scale, height: height * scale, scale };
    },
  });
}

// Mermaid returns diagram types without native shapes as an inline SVG. Boards
// store images by content hash, so upload it before any element refers to it.
async function storeFiles({ elements, files }: Diagram): Promise<Diagram> {
  const stored = new Map<string, BinaryFileData>();
  for (const file of files) {
    const bytes = Uint8Array.from(atob(file.dataURL.split(",")[1] ?? ""), (char) =>
      char.charCodeAt(0),
    );
    const id = (await uploadAsset(new Blob([bytes], { type: file.mimeType }))) as FileId;
    stored.set(file.id, { ...file, id });
  }
  return {
    files: [...stored.values()],
    elements: elements.map((el) => {
      const file = el.type === "image" && el.fileId ? stored.get(el.fileId) : undefined;
      return file && el.type === "image" ? { ...el, fileId: file.id, status: "saved" } : el;
    }),
  };
}

export async function insertDiagram(api: ExcalidrawImperativeAPI, diagram: Diagram) {
  const { elements, files } = await storeFiles(diagram);
  const [left, top, right, bottom] = getCommonBounds(elements);
  const { scrollX, scrollY, width, height, zoom } = api.getAppState();
  let dx = width / 2 / zoom.value - scrollX - (left + right) / 2;
  let dy = height / 2 / zoom.value - scrollY - (top + bottom) / 2;
  const existing = api.getSceneElements();
  const overlaps = existing.some((el) => {
    const [x1, y1, x2, y2] = getCommonBounds([el]);
    return x1 < right + dx && x2 > left + dx && y1 < bottom + dy && y2 > top + dy;
  });
  if (overlaps) {
    const [, sceneTop, sceneRight] = getCommonBounds(existing);
    dx = sceneRight + 80 - left;
    dy = sceneTop - top;
  }
  const placed = elements.map((el) => ({ ...el, x: el.x + dx, y: el.y + dy }));
  for (const el of placed) {
    const checked = element.safeParse(el);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      throw new Error(
        `This diagram can't be saved (${el.type} ${issue?.path.join(".")}: ${issue?.message}).`,
      );
    }
  }
  if (files.length) api.addFiles(files);
  api.updateScene({
    elements: [...api.getSceneElementsIncludingDeleted(), ...placed],
    appState: { selectedElementIds: Object.fromEntries(placed.map((el) => [el.id, true])) },
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
  api.scrollToContent(placed, { fitToContent: true });
}
