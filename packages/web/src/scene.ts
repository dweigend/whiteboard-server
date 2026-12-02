import {
  CaptureUpdateAction,
  convertToExcalidrawElements,
  elementsOverlappingBBox,
  exportToBlob,
  getCommonBounds,
  newElementWith,
} from "@excalidraw/excalidraw";
import type {
  ExcalidrawFrameElement,
  NonDeletedExcalidrawElement,
} from "@excalidraw/excalidraw/element/types";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import {
  type Bounds,
  type CommentAnchor,
  FEEDBACK_PNG_LIMIT,
  originOf,
  referenceFrameMeta,
} from "@whiteboard/shared";
import type { NewAnchor } from "./api";
import type { Pin } from "./comments";
import { withReference } from "./references";

/** Space around a screenshot, in board units. */
export const SCREENSHOT_PADDING = 24;

export type Point = { x: number; y: number };
export type Elements = readonly NonDeletedExcalidrawElement[];

/** What a new task is about. A point target keeps the exact position that was clicked. */
export type Target =
  | { type: "selection"; ids: string[]; elementId: string }
  | { type: "element"; elementId: string }
  | ({ type: "point" } & Point)
  | { type: "board" };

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

type Anchored = Pick<Pin, "anchor" | "orphaned">;

export function anchorLabel(elements: Elements, { anchor, orphaned }: Anchored) {
  switch (anchor.type) {
    case "board":
      return "Whole board";
    case "point":
      return "Point on the board";
    case "element":
      return orphaned
        ? "Element deleted"
        : (describeElement(elements, anchor.elementId) ?? "Element");
  }
}
const corner = (el: NonDeletedExcalidrawElement): Point => {
  const [, y, x] = getCommonBounds([el]);
  return { x, y };
};

/** The scene position that marks an anchor. Board tasks have none. */
export function anchorPoint(elements: Elements, { anchor, orphaned }: Anchored): Point | undefined {
  if (anchor.type === "board") return;
  if (anchor.type === "element" && !orphaned) {
    const el = elements.find((entry) => entry.id === anchor.elementId);
    if (el) return corner(el);
  }
  return { x: anchor.x, y: anchor.y };
}

export function targetLabel(elements: Elements, target: Target) {
  switch (target.type) {
    case "selection":
      return target.ids.length === 1
        ? (describeElement(elements, target.elementId) ?? "Element")
        : `${target.ids.length} elements`;
    case "element":
      return describeElement(elements, target.elementId) ?? "Element";
    case "point":
      return "This point";
    case "board":
      return "Whole board";
  }
}

export function targetBounds(elements: Elements, target: Target): Bounds | undefined {
  if (target.type === "board") return;
  if (target.type === "point") return { x: target.x, y: target.y, width: 0, height: 0 };
  const ids = new Set(target.type === "selection" ? target.ids : [target.elementId]);
  const found = elements.filter(({ id }) => ids.has(id));
  if (!found.length) return;
  const [x, y, right, bottom] = getCommonBounds(found);
  return { x, y, width: right - x, height: bottom - y };
}

export function targetPoint(elements: Elements, target: Target): Point | undefined {
  if (target.type === "board") return;
  if (target.type === "point") return target;
  const el = elements.find(({ id }) => id === target.elementId);
  return el && corner(el);
}

export function targetAnchor(target: Target): NewAnchor {
  switch (target.type) {
    case "selection":
    case "element":
      return { type: "element", elementId: target.elementId };
    case "point":
      return { type: "point", x: target.x, y: target.y };
    case "board":
      return { type: "board" };
  }
}

/** A follow-up is about the place where its pin is now. */
export function pinTarget(elements: Elements, { anchor, orphaned }: Anchored): Target {
  if (anchor.type === "board") return { type: "board" };
  if (anchor.type === "element" && !orphaned) {
    const { elementId } = anchor;
    if (elements.some(({ id }) => id === elementId)) return { type: "element", elementId };
  }
  return { type: "point", x: anchor.x, y: anchor.y };
}

/** A comment has one anchor. For several elements, use the one at the pin's corner. */
export function selectionTarget(elements: Elements, selected: readonly string[]) {
  const ids = new Set(selected);
  const chosen = elements.filter(
    // Selecting a shape or an arrow can also select its label.
    (el) => ids.has(el.id) && !(el.type === "text" && el.containerId && ids.has(el.containerId)),
  );
  if (!chosen.length) return;
  const [, top, right] = getCommonBounds(chosen);
  const distance = (el: NonDeletedExcalidrawElement) => {
    const { x, y } = corner(el);
    return Math.hypot(right - x, y - top);
  };
  const nearest = chosen.reduce((best, el) => (distance(el) < distance(best) ? el : best));
  const target: Target = {
    type: "selection",
    ids: chosen.map(({ id }) => id),
    elementId: nearest.id,
  };
  return target;
}

function nearPath(el: NonDeletedExcalidrawElement, { x, y }: Point, tolerance: number) {
  if (el.angle || !("points" in el)) return true;
  return el.points.some(([endX, endY], index) => {
    const [startX, startY] = el.points[Math.max(0, index - 1)] ?? [endX, endY];
    const [dx, dy] = [endX - startX, endY - startY];
    const [px, py] = [x - el.x - startX, y - el.y - startY];
    const along = Math.min(1, Math.max(0, (px * dx + py * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(px - along * dx, py - along * dy) <= tolerance;
  });
}

/**
 * The element that a click on the board means. Shapes and text are whole things. On frames
 * and images, the exact position matters more, so a click there stays a point.
 */
export function elementAt(elements: Elements, point: Point, tolerance: number) {
  let found: NonDeletedExcalidrawElement | undefined;
  let smallest = Number.POSITIVE_INFINITY;
  for (const el of elements) {
    if (el.type === "frame" || el.type === "magicframe") continue;
    const [left, top, right, bottom] = getCommonBounds([el]);
    const inside =
      point.x >= left - tolerance &&
      point.x <= right + tolerance &&
      point.y >= top - tolerance &&
      point.y <= bottom + tolerance;
    const area = (right - left) * (bottom - top);
    if (!inside || area > smallest || !nearPath(el, point, tolerance)) continue;
    found = el;
    smallest = area;
  }
  if (found?.type === "text" && found.containerId) {
    const { containerId } = found;
    found = elements.find(({ id }) => id === containerId) ?? found;
  }
  return found?.type === "image" || found?.type === "embeddable" || found?.type === "iframe"
    ? undefined
    : found;
}

export function jumpTo(api: ExcalidrawImperativeAPI, anchor: CommentAnchor, orphaned: boolean) {
  const point = anchorPoint(api.getSceneElements(), { anchor, orphaned });
  if (!point) return;
  const { width, height, zoom } = api.getAppState();
  api.updateScene({
    appState: {
      scrollX: width / 2 / zoom.value - point.x,
      scrollY: height / 2 / zoom.value - point.y,
    },
    captureUpdate: CaptureUpdateAction.NEVER,
  });
}

/** Live elements per origin. Discarding an origin removes exactly these elements. */
export function originCounts(elements: Elements, origins: Iterable<string>) {
  const counts = new Map<string, number>();
  const wanted = new Set(origins);
  for (const el of elements) {
    const origin = el.customData && originOf(el as unknown as Parameters<typeof originOf>[0]);
    if (origin && wanted.has(origin)) counts.set(origin, (counts.get(origin) ?? 0) + 1);
  }
  return counts;
}

export function referenceOf(el: NonDeletedExcalidrawElement | undefined) {
  if (el?.type !== "frame") return;
  return referenceFrameMeta.safeParse(el.customData?.whiteboard?.ref).data;
}

/** What a prompt can mention: every frame, with its reference if it has one. */
export const mentionFrames = (elements: Elements) =>
  elements.flatMap((el) =>
    el.type === "frame" || el.type === "magicframe"
      ? [{ name: el.name, reference: referenceOf(el) }]
      : [],
  );

export function setReference(
  api: ExcalidrawImperativeAPI,
  frameId: string,
  ref: ReturnType<typeof referenceOf>,
) {
  api.updateScene({
    elements: api.getSceneElementsIncludingDeleted().map((el) =>
      el.id === frameId && el.type === "frame" && !el.isDeleted
        ? newElementWith(el as ExcalidrawFrameElement, {
            customData: withReference(el.customData, ref),
          })
        : el,
    ),
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
}

async function imagesLoaded(api: ExcalidrawImperativeAPI, elements: Elements) {
  const cutoff = Date.now() + 5000;
  const missing = () => {
    const files = api.getFiles();
    return elements.some((el) => el.type === "image" && el.fileId && !files[el.fileId]);
  };
  while (missing() && Date.now() < cutoff) await new Promise((resolve) => setTimeout(resolve, 100));
}

/** Reads the size from the header, which every PNG starts with. */
export async function pngSize(image: Blob) {
  const header = new DataView(await image.slice(16, 24).arrayBuffer());
  return { pixelWidth: header.getUint32(0), pixelHeight: header.getUint32(4) };
}

/** The elements that show what a target is about. */
function contextElements(api: ExcalidrawImperativeAPI, target: Target): Elements {
  const elements = api.getSceneElements();
  if (target.type === "board") return elements;
  if (target.type === "selection") {
    const ids = new Set(target.ids);
    return elements.filter(
      (el) =>
        ids.has(el.id) ||
        (el.frameId && ids.has(el.frameId)) ||
        (el.type === "text" && el.containerId && ids.has(el.containerId)),
    );
  }
  const { scrollX, scrollY, width, height, zoom } = api.getAppState();
  const bounds = targetBounds(elements, target);
  if (!bounds) return elements;
  const overlapping = (x: number, y: number, w: number, h: number) =>
    elementsOverlappingBBox({ elements, bounds: [x, y, x + w, y + h], type: "overlap" });
  // As much as fits around the target on a large screen, at the current zoom.
  const marginX = Math.min(1200, width) / zoom.value / 2;
  const marginY = Math.min(900, height) / zoom.value / 2;
  const nearby = overlapping(
    bounds.x - marginX,
    bounds.y - marginY,
    bounds.width + 2 * marginX,
    bounds.height + 2 * marginY,
  );
  if (nearby.length) return nearby;
  const visible = overlapping(-scrollX, -scrollY, width / zoom.value, height / zoom.value);
  return visible.length ? visible : elements;
}

/** A ring that shows where a point target is, because the comment holds only coordinates. */
function marker({ x, y }: Point, zoom: number): Elements {
  const size = 28 / zoom;
  return convertToExcalidrawElements([
    {
      type: "ellipse",
      x: x - size / 2,
      y: y - size / 2,
      width: size,
      height: size,
      strokeColor: "#6965db",
      strokeWidth: 4 / zoom,
      roughness: 0,
    },
  ]) as unknown as Elements;
}

export type Snapshot = {
  image: Blob;
  /** Whether the pictured elements are still the same, so pixels still map to the board. */
  current: () => boolean;
};

/** Renders a compact PNG for a task. Returns undefined if there is nothing to show. */
export async function snapshot(
  api: ExcalidrawImperativeAPI,
  target: Target,
): Promise<Snapshot | undefined> {
  const elements = contextElements(api, target);
  if (!elements.length) return;
  const stamp = (entries: Elements) =>
    entries.map(({ id, version, versionNonce }) => `${id}:${version}:${versionNonce}`).join();
  const before = stamp(elements);
  const { viewBackgroundColor, zoom } = api.getAppState();
  // Excalidraw changes elements in place while they are dragged, so render a copy.
  const pictured = structuredClone([
    ...elements,
    ...(target.type === "point" ? marker(target, zoom.value) : []),
  ]);
  await imagesLoaded(api, elements);
  for (const limit of [2048, 1440, 960]) {
    const image: Blob = await exportToBlob({
      elements: pictured,
      files: api.getFiles(),
      appState: { exportBackground: true, viewBackgroundColor },
      exportPadding: SCREENSHOT_PADDING,
      mimeType: "image/png",
      getDimensions(width: number, height: number) {
        const scale = Math.min(2, limit / Math.max(width, height));
        return { width: width * scale, height: height * scale, scale };
      },
    });
    if (image.size <= FEEDBACK_PNG_LIMIT) {
      return { image, current: () => stamp(contextElements(api, target)) === before };
    }
  }
}
