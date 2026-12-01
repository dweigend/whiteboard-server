import type { LiveElement } from "@whiteboard/shared";

/** What the server accepts for one item. */
export const LIBRARY_ELEMENT_LIMIT = 500;

/** Adds everything that belongs to the selected elements: labels and the contents of frames. */
export function withAttached(elements: readonly LiveElement[], selected: Iterable<string>) {
  const ids = new Set(selected);
  for (const el of elements) if (el.frameId && ids.has(el.frameId)) ids.add(el.id);
  for (const el of elements) {
    if (el.type === "text" && el.containerId && ids.has(el.containerId)) ids.add(el.id);
  }
  return elements.filter(({ id }) => ids.has(id));
}

/** Renames references to copied elements and drops references to all others. */
function relink(el: LiveElement, idOf: (id: string) => string | undefined): LiveElement {
  const binding = (value: LiveElement["startBinding"]) => {
    const elementId = value && idOf(value.elementId);
    return elementId ? { ...value, elementId } : null;
  };
  const links = el.boundElements?.flatMap((link) => {
    const id = idOf(link.id);
    return id ? [{ ...link, id }] : [];
  });
  return {
    ...el,
    id: idOf(el.id) ?? el.id,
    boundElements: links?.length ? links : null,
    frameId: (el.frameId && idOf(el.frameId)) || null,
    ...(el.type === "text" && {
      containerId: (el.containerId && idOf(el.containerId)) || null,
    }),
    ...(el.type === "arrow" && {
      startBinding: binding(el.startBinding),
      endBinding: binding(el.endBinding),
    }),
  };
}

/** Otherwise, discarding an agent's result would also delete copies of it. */
function withoutOrigin(el: LiveElement): LiveElement {
  const whiteboard = el.customData?.whiteboard;
  if (typeof whiteboard !== "object" || whiteboard === null || !("origin" in whiteboard)) return el;
  const { customData, ...element } = el;
  const { whiteboard: _, ...others } = customData ?? {};
  const { origin, ...rest } = whiteboard;
  const kept = Object.keys(rest).length ? { ...others, whiteboard: rest } : others;
  return Object.keys(kept).length ? { ...element, customData: kept } : element;
}

/**
 * Copies elements for the library. `left` and `top` move to (0, 0). Values that only make
 * sense on the original board are reset, and the originals stay unchanged.
 */
export function toLibrary(
  elements: readonly LiveElement[],
  { left, top }: { left: number; top: number },
): LiveElement[] {
  const ids = new Set(elements.map(({ id }) => id));
  return elements.map((original) => {
    const el = withoutOrigin(
      relink(structuredClone(original), (id) => (ids.has(id) ? id : undefined)),
    );
    return {
      ...el,
      x: (el.x ?? 0) - left,
      y: (el.y ?? 0) - top,
      version: 1,
      versionNonce: 0,
      updated: 1,
      index: null,
      locked: false,
    };
  });
}

/** Creates independent copies with new IDs. `x` and `y` are where (0, 0) goes. */
export function fromLibrary(
  elements: readonly LiveElement[],
  { x, y }: { x: number; y: number },
  createId: () => string = () => crypto.randomUUID(),
): LiveElement[] {
  const ids = new Map(elements.map(({ id }) => [id, createId()]));
  const groups = new Map<string, string>();
  const groupOf = (group: string) => {
    const next = groups.get(group) ?? createId();
    groups.set(group, next);
    return next;
  };
  return elements.map((original) => {
    // Items from other clients and older versions can still have an origin.
    const el = withoutOrigin(relink(structuredClone(original), (id) => ids.get(id)));
    return {
      ...el,
      x: (el.x ?? 0) + x,
      y: (el.y ?? 0) + y,
      groupIds: ((el.groupIds as string[] | undefined) ?? []).map(groupOf),
      version: 1,
      versionNonce: Math.floor(Math.random() * 2 ** 31),
      updated: Date.now(),
      // Excalidraw assigns the position at the top of the board.
      index: null,
      ...(el.type === "image" && { status: "saved" }),
    };
  });
}

/** Excalidraw selects groups by ID, in addition to their elements. */
export function selectionOf(elements: readonly LiveElement[]) {
  const frames = new Set(elements.filter(({ type }) => type === "frame").map(({ id }) => id));
  const selectable = elements.filter(
    (el) => !(el.type === "text" && el.containerId) && !(el.frameId && frames.has(el.frameId)),
  );
  const outermost = selectable.flatMap((el) => (el.groupIds as string[] | undefined)?.at(-1) ?? []);
  return {
    selectedElementIds: Object.fromEntries(selectable.map(({ id }) => [id, true as const])),
    selectedGroupIds: Object.fromEntries(outermost.map((group) => [group, true])),
  };
}
