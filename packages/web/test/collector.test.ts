import { expect, test } from "bun:test";
import { ASSET_LIMIT } from "@whiteboard/shared";
import {
  collectorChannel,
  dominantColors,
  orderedCollectorFrames,
  readCollectorMessage,
  resolveCollectorFrame,
} from "../src/collector";

test("dominant colors combine similar opaque samples and rank bins by frequency", () => {
  const pixels = new Uint8ClampedArray([
    246, 30, 20, 255, 254, 28, 12, 255, 10, 112, 220, 255, 1, 2, 3, 0,
  ]);
  expect(dominantColors(pixels)).toEqual(["#fa1d10", "#0a70dc"]);
  expect(dominantColors(new Uint8ClampedArray([1, 2, 3, 190]))).toEqual([]);
  const manyColors = new Uint8ClampedArray(6 * 4);
  for (let i = 0; i < 6; i++) manyColors.set([i * 32, 0, 0, 255], i * 4);
  expect(dominantColors(manyColors)).toHaveLength(5);
});

const importImage = {
  channel: collectorChannel,
  requestId: "capture-1",
  type: "import-image",
  bytes: new Uint8Array([0x89, 0x50]),
  mimeType: " IMAGE/PNG ",
};

test("collector validates request envelopes and sanitizes optional metadata", () => {
  expect(readCollectorMessage({ ...importImage, channel: "unrelated" })).toBeUndefined();
  expect(readCollectorMessage({ ...importImage, requestId: 123 })).toBeUndefined();
  expect(readCollectorMessage({ ...importImage, type: "import-result" })).toBeUndefined();
  expect(readCollectorMessage({ ...importImage, type: "ping" })).toEqual({
    requestId: "capture-1",
    type: "ping",
  });
  expect(
    readCollectorMessage({
      ...importImage,
      expectedBoardId: "board-a",
      frameIndex: 9,
      maxEdge: 1600,
      pageUrl: "https://example.test",
      sourceUrl: "javascript:alert(1)",
      dropClientPoint: { clientX: -4, clientY: 32, extra: true },
    }),
  ).toMatchObject({
    type: "import-image",
    mimeType: "image/png",
    expectedBoardId: "board-a",
    frameIndex: 9,
    maxEdge: 420,
    pageUrl: "https://example.test",
    sourceUrl: undefined,
    dropClientPoint: { clientX: -4, clientY: 32 },
  });
});

test("collector rejects malformed imports before any image work", () => {
  for (const invalid of [
    { bytes: [] },
    { bytes: new ArrayBuffer(0) },
    { bytes: new ArrayBuffer(ASSET_LIMIT + 1) },
    { mimeType: "text/html" },
    { filename: false },
    { expectedBoardId: "" },
    { frameIndex: 0 },
    { frameIndex: 10 },
    { frameIndex: 1.5 },
    { maxEdge: Number.POSITIVE_INFINITY },
    { dropClientPoint: { clientX: Number.NaN, clientY: 20 } },
  ]) {
    expect(readCollectorMessage({ ...importImage, ...invalid })).toMatchObject({
      requestId: "capture-1",
      type: "invalid",
    });
  }
});

test("collector frame indexes are one-based, references first, then top-to-bottom and left-to-right", () => {
  const frame = (id: string, x: number, y: number) => ({
    id,
    x,
    y,
    type: "frame" as const,
    isDeleted: false,
  });
  const reference = { whiteboard: { ref: { role: "style", label: "Colors" } } };
  const elements = [
    frame("right", 50, 0),
    { ...frame("deleted", 0, -50), isDeleted: true, customData: reference },
    { ...frame("ref", 0, 200), customData: reference },
    { ...frame("left", 25, 0), type: "magicframe" as const },
    { ...frame("rectangle", 0, -50), type: "rectangle" as const },
    frame("bottom", 0, 20),
  ];
  expect(orderedCollectorFrames(elements).map(({ id }) => id)).toEqual([
    "ref",
    "left",
    "right",
    "bottom",
  ]);
  expect(resolveCollectorFrame(elements, 1)?.id).toBe("ref");
  expect(resolveCollectorFrame(elements, 4)?.id).toBe("bottom");
  expect(resolveCollectorFrame(elements, 5)).toBeUndefined();
});
