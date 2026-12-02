import { z } from "zod";
import type { LiveElement } from "./index";
import { type Bounds, id } from "./primitives";
import { brokenReferences } from "./references";

export const MOODBOARD_DEFAULT_MAX_EDGE = 420;
export const MOODBOARD_MIN_MAX_EDGE = 120;
export const MOODBOARD_MAX_MAX_EDGE = 420;
const moodboardMinEdge = 16;

function positiveFinite(value: number) {
  return Number.isFinite(value) && value > 0;
}

export function clampMoodboardMaxEdge(value = MOODBOARD_DEFAULT_MAX_EDGE) {
  return Number.isFinite(value)
    ? Math.min(MOODBOARD_MAX_MAX_EDGE, Math.max(MOODBOARD_MIN_MAX_EDGE, value))
    : MOODBOARD_DEFAULT_MAX_EDGE;
}

export function fitMoodboardSize(
  naturalWidth: number,
  naturalHeight: number,
  maxEdge = MOODBOARD_DEFAULT_MAX_EDGE,
): { width: number; height: number } {
  const [width, height] =
    positiveFinite(naturalWidth) && positiveFinite(naturalHeight)
      ? [naturalWidth, naturalHeight]
      : [320, 240];
  const scale = Math.min(1, clampMoodboardMaxEdge(maxEdge) / Math.max(width, height));
  return {
    width: Math.max(moodboardMinEdge, width * scale),
    height: Math.max(moodboardMinEdge, height * scale),
  };
}

export function planMoodboardSlot({
  anchor,
  naturalWidth,
  naturalHeight,
  slotIndex,
  maxEdge = MOODBOARD_DEFAULT_MAX_EDGE,
  columns = 4,
  gap = 20,
  frameBounds,
  existingFrameItemCount,
}: {
  anchor: { x: number; y: number };
  naturalWidth: number;
  naturalHeight: number;
  slotIndex: number;
  maxEdge?: number;
  columns?: number;
  gap?: number;
  frameBounds?: Bounds | null;
  existingFrameItemCount?: number;
}) {
  const index = Number.isSafeInteger(slotIndex) ? Math.max(0, slotIndex) : 0;
  const nextSlotIndex = index + 1;
  const edge = clampMoodboardMaxEdge(maxEdge);
  const spacing = Number.isFinite(gap) ? Math.max(0, gap) : 20;
  const columnLimit = Number.isSafeInteger(columns) ? Math.max(1, columns) : 4;
  if (frameBounds && positiveFinite(frameBounds.width) && positiveFinite(frameBounds.height)) {
    const padding = Math.min(20, frameBounds.width / 4, frameBounds.height / 4);
    const innerWidth = frameBounds.width - 2 * padding;
    const innerHeight = frameBounds.height - 2 * padding;
    const frameColumns = Math.min(
      columnLimit,
      Math.max(1, Math.ceil(innerWidth / (edge + spacing))),
    );
    const cellWidth = Math.min(edge, (innerWidth - (frameColumns - 1) * spacing) / frameColumns);
    const cellHeight = Math.min(edge, innerHeight);
    const pitchX = cellWidth + spacing;
    const pitchY = cellHeight + spacing;
    const frameRows = Math.floor((innerHeight - cellHeight) / pitchY) + 1;
    const count =
      existingFrameItemCount !== undefined && Number.isSafeInteger(existingFrameItemCount)
        ? Math.max(0, existingFrameItemCount)
        : index;
    // Keep placements inside the frame by reusing slots once the grid is full.
    const slot = count % (frameColumns * frameRows);
    const size = fitMoodboardSize(naturalWidth, naturalHeight, edge);
    const scale = Math.min(1, cellWidth / size.width, cellHeight / size.height);
    return {
      x: frameBounds.x + padding + (slot % frameColumns) * pitchX,
      y: frameBounds.y + padding + Math.floor(slot / frameColumns) * pitchY,
      width: size.width * scale,
      height: size.height * scale,
      nextSlotIndex,
    };
  }
  const pitch = edge + spacing;
  return {
    x: anchor.x + (index % columnLimit) * pitch,
    y: anchor.y + Math.floor(index / columnLimit) * pitch,
    ...fitMoodboardSize(naturalWidth, naturalHeight, edge),
    nextSlotIndex,
  };
}

function boundsFromEdges(left: number, top: number, right: number, bottom: number): Bounds {
  return { x: left, y: top, width: right - left, height: bottom - top };
}

const pointElements = new Set(["arrow", "line", "freedraw"]);

export function elementBounds({
  type,
  x = 0,
  y = 0,
  width = 0,
  height = 0,
  angle,
  points,
}: LiveElement): Bounds {
  // Linear elements can extend to the left or above their origin.
  const vertices =
    pointElements.has(type) && points?.length
      ? points
      : ([
          [0, 0],
          [width, 0],
          [width, height],
          [0, height],
        ] as const);
  let minX = Number.POSITIVE_INFINITY;
  let minY = minX;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = maxX;
  for (const [px, py] of vertices) {
    minX = Math.min(minX, px);
    minY = Math.min(minY, py);
    maxX = Math.max(maxX, px);
    maxY = Math.max(maxY, py);
  }
  if (typeof angle !== "number" || angle === 0) {
    return { x: x + minX, y: y + minY, width: maxX - minX, height: maxY - minY };
  }
  const centerX = minX / 2 + maxX / 2;
  const centerY = minY / 2 + maxY / 2;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  let left = Number.POSITIVE_INFINITY;
  let top = left;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = right;
  for (const [px, py] of vertices) {
    const dx = px - centerX;
    const dy = py - centerY;
    const rx = dx * cos - dy * sin;
    const ry = dx * sin + dy * cos;
    left = Math.min(left, rx);
    right = Math.max(right, rx);
    top = Math.min(top, ry);
    bottom = Math.max(bottom, ry);
  }
  return { x: x + centerX + left, y: y + centerY + top, width: right - left, height: bottom - top };
}

export function contentBounds(elements: Iterable<LiveElement>): Bounds | null {
  let left = Number.POSITIVE_INFINITY;
  let top = left;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = right;
  for (const el of elements) {
    const { x, y, width, height } = elementBounds(el);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + width);
    bottom = Math.max(bottom, y + height);
  }
  return left === Number.POSITIVE_INFINITY ? null : boundsFromEdges(left, top, right, bottom);
}

export const layoutDiagnostic = z.discriminatedUnion("type", [
  z.object({ type: z.literal("overlap"), elementIds: z.tuple([id, id]) }),
  z.object({
    type: z.literal("broken_arrow_reference"),
    elementId: id,
    endpoint: z.enum(["start", "end"]),
  }),
  z.object({ type: z.literal("text_overflow"), elementId: id, containerId: id.optional() }),
]);
export type LayoutDiagnostic = z.infer<typeof layoutDiagnostic>;

export const LAYOUT_DIAGNOSTIC_LIMIT = 50;
const nonShapes = new Set(["frame", "magicframe", "arrow", "line", "freedraw"]);

function textOverflows(el: LiveElement, container?: LiveElement): boolean {
  const { text, fontSize, lineHeight, fontFamily } = el;
  if (typeof text !== "string" || typeof fontSize !== "number" || fontSize <= 0) return false;
  const { width, height } = container ?? el;
  const padding = container && container.type !== "arrow" ? 10 : 0;
  const lines = text.split("\n");
  const widthFactor = fontFamily === 3 ? 0.6 : 0.55;
  let longest = 0;
  for (const line of lines) {
    let em = 0;
    for (const char of line) {
      if (/\p{Mark}/u.test(char)) continue;
      if (fontFamily === 3) em += widthFactor;
      else if (/[il.,'!| ]/.test(char)) em += 0.3;
      else if (/[MW@]/.test(char)) em += 0.85;
      else if (
        /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(char)
      )
        em += 1;
      else em += widthFactor;
    }
    longest = Math.max(longest, em);
  }
  const estimateHeight =
    lines.length * fontSize * (typeof lineHeight === "number" ? lineHeight : 1.2);
  // A tolerance leaves room for variation between the renderer's fonts and these estimates.
  return (
    (width !== undefined && longest * fontSize > Math.max(0, width - padding) * 1.1 + 4) ||
    (height !== undefined && estimateHeight > Math.max(0, height - padding) * 1.1 + 4)
  );
}

export function diagnoseLayout(
  elements: readonly LiveElement[],
  changedIds?: ReadonlySet<string>,
): LayoutDiagnostic[] {
  if (changedIds?.size === 0) return [];
  const changed = (elId: string) => !changedIds || changedIds.has(elId);
  const sorted = [...elements].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const byId = new Map(sorted.map((el) => [el.id, el]));
  const diagnostics: LayoutDiagnostic[] = [];
  const siblings = new Map<string | null, { id: string; bounds: Bounds }[]>();

  for (const el of sorted) {
    if (el.type === "arrow" && changed(el.id)) {
      const broken = brokenReferences(el, byId);
      for (const [endpoint, field] of [
        ["start", "startBinding"],
        ["end", "endBinding"],
      ] as const) {
        if (broken.includes(field)) {
          diagnostics.push({
            type: "broken_arrow_reference",
            elementId: el.id,
            endpoint,
          });
        }
      }
    }
    if (el.type === "text") {
      const container = el.containerId ? byId.get(el.containerId) : undefined;
      // Arrow labels sit over a connector without being constrained by its height.
      if (
        (changed(el.id) || (container && changed(container.id))) &&
        textOverflows(el, container?.type === "arrow" ? undefined : container)
      ) {
        diagnostics.push({ type: "text_overflow", elementId: el.id, containerId: container?.id });
      }
    }
    if (diagnostics.length >= LAYOUT_DIAGNOSTIC_LIMIT)
      return diagnostics.slice(0, LAYOUT_DIAGNOSTIC_LIMIT);
    if (nonShapes.has(el.type) || (el.type === "text" && el.containerId)) continue;
    const bounds = elementBounds(el);
    if (bounds.width < 4 || bounds.height < 4) continue;
    const frame = el.frameId ?? null;
    const group = siblings.get(frame) ?? [];
    group.push({ id: el.id, bounds });
    siblings.set(frame, group);
  }

  for (const group of siblings.values()) {
    group.sort((a, b) => a.bounds.x - b.bounds.x);
    const changedShapes = group.filter((shape) => changed(shape.id));
    if (!changedShapes.length) continue;
    let changedIndex = 0;
    for (const [i, a] of group.entries()) {
      const aChanged = changed(a.id);
      if (aChanged) changedIndex++;
      const candidates = aChanged ? group : changedShapes;
      for (let j = aChanged ? i + 1 : changedIndex; j < candidates.length; j++) {
        const b = candidates[j];
        if (!b) break;
        const width =
          Math.min(a.bounds.x + a.bounds.width, b.bounds.x + b.bounds.width) - b.bounds.x;
        if (width < 4) break;
        const height =
          Math.min(a.bounds.y + a.bounds.height, b.bounds.y + b.bounds.height) -
          Math.max(a.bounds.y, b.bounds.y);
        const smaller = Math.min(
          a.bounds.width * a.bounds.height,
          b.bounds.width * b.bounds.height,
        );
        if (height >= 4 && width * height >= smaller * 0.25) {
          const elementIds: [string, string] = a.id < b.id ? [a.id, b.id] : [b.id, a.id];
          diagnostics.push({ type: "overlap", elementIds });
          if (diagnostics.length >= LAYOUT_DIAGNOSTIC_LIMIT) return diagnostics;
        }
      }
    }
  }
  return diagnostics;
}
