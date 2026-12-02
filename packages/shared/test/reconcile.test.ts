import { expect, test } from "bun:test";
import { browserBatch, layerIdOf, liveElement, repairReferences, scene, winsLww } from "../src";
import type { LiveElement } from "../src";

test("equal versions converge to the lower nonce in both arrival orders", () => {
  const lower = { version: 5, versionNonce: 1 };
  const higher = { version: 5, versionNonce: 2 };
  for (const [first, second] of [
    [lower, higher],
    [higher, lower],
  ] as const) {
    expect(winsLww(second, first) ? second : first).toEqual(lower);
  }
  expect(winsLww(lower, lower)).toBe(false);
  expect(winsLww({ version: 6, versionNonce: 2 }, lower)).toBe(true);
});

test("cleans forward links and reconstructs reciprocal links independently of input order", () => {
  function live(id: string, type: LiveElement["type"], fields: Partial<LiveElement>): LiveElement {
    return { id, type, version: 1, versionNonce: 0, isDeleted: false, ...fields };
  }
  const shape = live("shape", "rectangle", {
    frameId: "missing",
    boundElements: [{ id: "missing", type: "arrow" }],
  });
  const a = live("a", "text", { containerId: shape.id });
  const b = live("b", "text", { containerId: shape.id });
  const arrow = live("arrow", "arrow", {
    startBinding: { elementId: shape.id },
    endBinding: { elementId: "missing" },
  });
  for (const input of [
    [shape, a, b, arrow],
    [arrow, b, a, shape],
  ]) {
    const repaired = new Map(
      repairReferences(new Map(input.map((el) => [el.id, el]))).map((el) => [el.id, el]),
    );
    expect(repaired.get("shape")).toMatchObject({
      frameId: null,
      boundElements: [
        { id: "a", type: "text" },
        { id: "arrow", type: "arrow" },
      ],
    });
    expect(repaired.get("b")?.containerId).toBeNull();
    expect(repaired.get("arrow")?.endBinding).toBeNull();
  }
});

const rendering = {
  angle: 0,
  backgroundColor: "transparent",
  strokeColor: "#1e1e1e",
  fillStyle: "solid",
  strokeWidth: 2,
  strokeStyle: "solid",
  roughness: 1,
  opacity: 100,
  seed: 1,
  roundness: null,
};
const rectangle: LiveElement = {
  ...rendering,
  id: "rect",
  version: 1,
  versionNonce: 1,
  type: "rectangle",
  isDeleted: false,
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  groupIds: [],
};

test("requires every base renderer field on live elements", () => {
  const invalid = {
    angle: Number.NaN,
    backgroundColor: 1,
    strokeColor: false,
    fillStyle: null,
    strokeWidth: Number.POSITIVE_INFINITY,
    strokeStyle: 2,
    roughness: Number.NEGATIVE_INFINITY,
    opacity: 101,
    seed: 2.5,
    roundness: [],
  };
  expect(liveElement.parse(rectangle)).toEqual(rectangle);
  for (const [field, value] of Object.entries(invalid)) {
    for (const invalidValue of [value, undefined]) {
      const result = liveElement.safeParse({ ...rectangle, [field]: invalidValue });
      expect(result.error?.issues).toContainEqual(expect.objectContaining({ path: [field] }));
    }
  }
  expect(liveElement.safeParse({ ...rectangle, opacity: -1 }).success).toBe(false);
  expect(liveElement.parse({ ...rectangle, opacity: 0, roundness: {} }).roundness).toEqual({});
});

test("validates import URLs in live element metadata", () => {
  const capturedAt = "2026-01-01T00:00:00.000Z";
  const withImport = (sourceUrl: string, pageUrl: string) => ({
    ...rectangle,
    customData: { whiteboard: { import: { capturedAt, sourceUrl, pageUrl } } },
  });
  const url = "https://example.test/image.png";
  expect(liveElement.safeParse(withImport(url, url)).success).toBe(true);
  const invalid = liveElement.safeParse(withImport("javascript:alert(1)", "file:///image.png"));
  expect(invalid.error?.issues.map(({ path }) => path)).toEqual([
    ["customData", "whiteboard", "import", "sourceUrl"],
    ["customData", "whiteboard", "import", "pageUrl"],
  ]);
});

test("accepts unknown custom metadata and refuses nested inline image data", () => {
  const base = { batchId: "a", senderClientId: "b", baseRevision: 0 };
  const el = rectangle;
  const customData = { whiteboard: { layerId: "notes", nested: 42 }, external: ["preserved"] };
  expect(
    browserBatch.parse({ ...base, elements: [{ ...el, customData }] }).elements[0],
  ).toMatchObject({ customData });
  expect(
    browserBatch.safeParse({
      ...base,
      elements: [{ ...el, customData: { nested: ["data:image/png;base64,abc"] } }],
    }).success,
  ).toBe(false);
});

test("the reserved layer defaults without replacing unrelated metadata", () => {
  const node: LiveElement = {
    id: "box",
    type: "rectangle",
    isDeleted: false,
    version: 1,
    versionNonce: 0,
  };
  expect(layerIdOf({ ...node, customData: { provider: { a: 10 } } })).toBe("default");
  expect(layerIdOf({ ...node, customData: { whiteboard: { layerId: "notes" } } })).toBe("notes");
});

test("arrow targets follow Excalidraw 0.18.1 bindability independently of locks", () => {
  const shape: LiveElement = {
    id: "target",
    type: "rectangle",
    version: 1,
    versionNonce: 0,
    isDeleted: false,
  };
  const arrow: LiveElement = {
    ...shape,
    id: "arrow",
    type: "arrow",
    startBinding: { elementId: shape.id },
  };
  for (const type of ["line", "arrow", "freedraw", "text"] as const) {
    const target: LiveElement = { ...shape, type, containerId: type === "text" ? "box" : null };
    expect(
      repairReferences(
        new Map([
          [target.id, target],
          [arrow.id, arrow],
        ]),
      ).find((el) => el.id === arrow.id)?.startBinding,
    ).toBeNull();
  }
  const standalone: LiveElement = { ...shape, type: "text", locked: true };
  expect(
    repairReferences(
      new Map([
        [standalone.id, standalone],
        [arrow.id, arrow],
      ]),
    ),
  ).toMatchObject([{ id: standalone.id, boundElements: [{ id: arrow.id, type: "arrow" }] }]);
});

test("frame names default to null and stored scenes normalize legacy elements", () => {
  const frame = liveElement.parse({ ...rectangle, id: "frame1", type: "frame" });
  expect(frame.name).toBeNull();
  expect(
    liveElement.safeParse({ ...rectangle, id: "frame2", type: "frame", name: 123 }).success,
  ).toBe(false);
  const parsed = scene.parse({
    id: "default",
    slug: "default",
    name: "Default",
    revision: 1,
    elements: [
      {
        id: "legacy",
        type: "rectangle",
        x: 1,
        y: 2,
        width: 10,
        height: 10,
        version: 1,
        versionNonce: 0,
        isDeleted: false,
      },
      {
        id: "legacy-frame",
        type: "frame",
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        version: 1,
        versionNonce: 0,
        isDeleted: false,
      },
    ],
    tombstones: [],
  });
  expect(parsed.elements[0]).toMatchObject({
    angle: 0,
    backgroundColor: "transparent",
    groupIds: [],
  });
  expect(parsed.elements[1]).toMatchObject({ name: null, angle: 0 });
});
