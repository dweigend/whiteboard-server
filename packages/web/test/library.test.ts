import { expect, test } from "bun:test";
import { type LiveElement, createLibraryItem, liveElement } from "@whiteboard/shared";
import { fromLibrary, selectionOf, toLibrary, withAttached } from "../src/library";

function element(id: string, changes: Record<string, unknown> = {}): LiveElement {
  return liveElement.parse({
    id,
    type: "rectangle",
    version: 7,
    versionNonce: 99,
    isDeleted: false,
    index: "a1",
    x: 100,
    y: 50,
    width: 40,
    height: 30,
    angle: 0,
    backgroundColor: "transparent",
    strokeColor: "#1e1e1e",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    seed: 5,
    roundness: null,
    groupIds: [],
    locked: true,
    updated: 1234,
    ...changes,
  });
}
const text = (id: string, containerId: string | null, changes = {}) =>
  element(id, {
    type: "text",
    text: id,
    originalText: id,
    fontSize: 20,
    fontFamily: 2,
    lineHeight: 1.25,
    containerId,
    ...changes,
  });

const hash = "a".repeat(64);
const board = () => [
  element("frame", { type: "frame", name: "Card" }),
  element("box", {
    frameId: "frame",
    groupIds: ["inner", "outer"],
    boundElements: [
      { id: "label", type: "text" },
      { id: "arrow", type: "arrow" },
      { id: "outside-arrow", type: "arrow" },
    ],
    customData: { whiteboard: { origin: "task", layerId: "main" }, note: "keep" },
  }),
  text("label", "box", { frameId: "frame" }),
  element("photo", {
    type: "image",
    fileId: hash,
    scale: [1, 1],
    status: "saved",
    groupIds: ["outer"],
  }),
  element("arrow", {
    type: "arrow",
    points: [
      [0, 0],
      [10, 0],
    ],
    startBinding: { elementId: "box", focus: 0.5, gap: 1 },
    endBinding: { elementId: "outside", focus: 0, gap: 1 },
  }),
  element("outside"),
];
const without = (...ids: string[]) => board().filter(({ id }) => !ids.includes(id));

test("labels and the contents of frames belong to a selection", () => {
  const chosen = withAttached(board(), ["frame"]);
  expect(chosen.map(({ id }) => id)).toEqual(["frame", "box", "label"]);
  expect(withAttached(board(), ["label"]).map(({ id }) => id)).toEqual(["label"]);
});

test("saved elements start at (0, 0) and keep only references to each other", () => {
  const originals = without("outside");
  const before = structuredClone(originals);
  const saved = toLibrary(originals, { left: 100, top: 50 });
  expect(originals).toEqual(before);
  expect(createLibraryItem.safeParse({ name: "Card", elements: saved }).success).toBe(true);

  const byId = new Map(saved.map((el) => [el.id, el]));
  for (const el of saved) {
    expect([el.x, el.y, el.version, el.index, el.locked]).toEqual([0, 0, 1, null, false]);
  }
  const box = byId.get("box");
  expect(box?.boundElements?.map(({ id }) => id)).toEqual(["label", "arrow"]);
  expect(box?.frameId).toBe("frame");
  expect(box?.groupIds).toEqual(["inner", "outer"]);
  // A discarded agent result must not take later copies with it.
  expect(box?.customData).toEqual({ whiteboard: { layerId: "main" }, note: "keep" });
  expect(byId.get("label")?.containerId).toBe("box");
  expect(byId.get("arrow")?.startBinding).toEqual({ elementId: "box", focus: 0.5, gap: 1 });
  expect(byId.get("arrow")?.endBinding).toBeNull();
  expect(byId.get("photo")?.fileId).toBe(hash);
});

test("a part of a frame or container is saved without it", () => {
  const [label] = toLibrary(without("frame", "box", "photo", "arrow", "outside"), {
    left: 0,
    top: 0,
  });
  expect([label?.id, label?.containerId, label?.frameId]).toEqual(["label", null, null]);
});

test("every insertion is an independent copy with consistent references", () => {
  const saved = toLibrary(without("outside"), { left: 100, top: 50 });
  const before = structuredClone(saved);
  const first = fromLibrary(saved, { x: 10, y: 20 });
  const second = fromLibrary(saved, { x: 10, y: 20 });
  expect(saved).toEqual(before);

  const ids = [...saved, ...first, ...second].map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const el of [...first, ...second]) {
    expect(liveElement.safeParse(el).success).toBe(true);
    expect([el.x, el.y, el.index]).toEqual([10, 20, null]);
  }

  const [frame, box, label, photo, arrow] = first;
  if (!frame || !box || !label || !photo || !arrow) throw new Error("Missing copies");
  expect([box.frameId, label.frameId]).toEqual([frame.id, frame.id]);
  expect(label.containerId).toBe(box.id);
  expect(box.boundElements?.map(({ id }) => id)).toEqual([label.id, arrow.id]);
  expect(arrow.startBinding?.elementId).toBe(box.id);
  expect(photo.fileId).toBe(hash);

  // Nested groups stay together and don't join the copies of another insertion.
  const [inner, outer] = box.groupIds as string[];
  expect(photo.groupIds).toEqual([outer]);
  expect(inner).not.toBe(outer);
  expect(["inner", "outer"]).not.toContain(outer);
  expect(second[1]?.groupIds).not.toContain(outer);
});

test("an inserted copy never belongs to an agent's result", () => {
  const tagged = (id: string, customData: Record<string, unknown>) => element(id, { customData });
  const saved = [
    tagged("mixed", { whiteboard: { origin: "task", layerId: "main" }, note: "keep" }),
    tagged("other", { whiteboard: { origin: "task" }, note: "keep" }),
    tagged("only", { whiteboard: { origin: "task" } }),
    tagged("untagged", { whiteboard: {} }),
  ];
  const before = structuredClone(saved);
  const copies = fromLibrary(saved, { x: 0, y: 0 });
  expect(saved).toEqual(before);
  expect(copies.map(({ customData }) => customData)).toEqual([
    { whiteboard: { layerId: "main" }, note: "keep" },
    { note: "keep" },
    undefined,
    { whiteboard: {} },
  ]);
  expect(copies[2] && "customData" in copies[2]).toBe(false);
});

test("an inserted copy is selected as Excalidraw selects it", () => {
  const copies = fromLibrary(without("outside", "frame"), { x: 0, y: 0 });
  const [box, label, photo, arrow] = copies;
  const { selectedElementIds, selectedGroupIds } = selectionOf(copies);
  expect(Object.keys(selectedElementIds)).toEqual(
    [box, photo, arrow].map((el) => el?.id ?? "missing"),
  );
  expect(selectedElementIds).not.toHaveProperty(label?.id ?? "");
  expect(Object.keys(selectedGroupIds)).toEqual([(photo?.groupIds as string[])[0] ?? ""]);

  const framed = fromLibrary(without("outside", "photo", "arrow"), { x: 0, y: 0 });
  expect(Object.keys(selectionOf(framed).selectedElementIds)).toEqual([framed[0]?.id ?? ""]);
});
