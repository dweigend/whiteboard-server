import { expect, test } from "bun:test";
import {
  MOODBOARD_DEFAULT_MAX_EDGE,
  envSchema,
  fitMoodboardSize,
  imageImportMetadata,
  planMoodboardSlot,
} from "../src";

test("moodboard sizing keeps aspect ratio and leaves small images at natural size", () => {
  expect(fitMoodboardSize(1600, 800)).toEqual({ width: MOODBOARD_DEFAULT_MAX_EDGE, height: 210 });
  expect(fitMoodboardSize(75, 120)).toEqual({ width: 75, height: 120 });
  expect(fitMoodboardSize(100, 200, 80)).toEqual({ width: 60, height: 120 });
});

test("moodboard sizing clamps extreme ratios and handles invalid dimensions", () => {
  expect(fitMoodboardSize(100_000, 1)).toEqual({ width: 420, height: 16 });
  expect(fitMoodboardSize(1, 100_000)).toEqual({ width: 16, height: 420 });
  expect(fitMoodboardSize(0, 500)).toEqual({ width: 320, height: 240 });
  expect(fitMoodboardSize(200, Number.POSITIVE_INFINITY)).toEqual({ width: 320, height: 240 });
});

const grid = { anchor: { x: 10, y: -50 }, naturalWidth: 80, naturalHeight: 40 };

test("moodboard sizing and placement cap an explicit maximum edge at 420", () => {
  expect(fitMoodboardSize(1600, 800, 1600)).toEqual({ width: 420, height: 210 });
  expect(
    planMoodboardSlot({
      ...grid,
      naturalWidth: 1600,
      naturalHeight: 800,
      slotIndex: 1,
      maxEdge: 1600,
    }),
  ).toEqual({ x: 450, y: -50, width: 420, height: 210, nextSlotIndex: 2 });
});

test("moodboard placement advances across columns and wraps from the anchor", () => {
  expect(planMoodboardSlot({ ...grid, slotIndex: 3 })).toEqual({
    x: 1330,
    y: -50,
    width: 80,
    height: 40,
    nextSlotIndex: 4,
  });
  expect(planMoodboardSlot({ ...grid, slotIndex: 4 })).toEqual({
    x: 10,
    y: 390,
    width: 80,
    height: 40,
    nextSlotIndex: 5,
  });
  expect(planMoodboardSlot({ ...grid, slotIndex: 3, columns: 2, maxEdge: 50, gap: 5 })).toEqual({
    x: 135,
    y: 75,
    width: 80,
    height: 40,
    nextSlotIndex: 4,
  });
});

test("moodboard placement uses the frame count and wraps to the next frame row", () => {
  const frameBounds = { x: -100, y: 50, width: 1000, height: 920 };
  const input = { ...grid, columns: 2, frameBounds, slotIndex: 9 };
  expect(planMoodboardSlot({ ...input, existingFrameItemCount: 1 })).toEqual({
    x: 360,
    y: 70,
    width: 80,
    height: 40,
    nextSlotIndex: 10,
  });
  expect(planMoodboardSlot({ ...input, slotIndex: 2 })).toEqual({
    x: -80,
    y: 510,
    width: 80,
    height: 40,
    nextSlotIndex: 3,
  });
});

test("moodboard placement scales down for a narrow frame", () => {
  const frameBounds = { x: 100, y: 200, width: 120, height: 90 };
  expect(
    planMoodboardSlot({
      ...grid,
      naturalWidth: 800,
      naturalHeight: 400,
      slotIndex: 0,
      frameBounds,
    }),
  ).toEqual({ x: 120, y: 220, width: 80, height: 40, nextSlotIndex: 1 });
});

test("moodboard placement shares frame width between columns", () => {
  const input = {
    ...grid,
    naturalWidth: 800,
    naturalHeight: 400,
    frameBounds: { x: 100, y: 200, width: 600, height: 400 },
  };
  expect(planMoodboardSlot({ ...input, slotIndex: 0 })).toEqual({
    x: 120,
    y: 220,
    width: 270,
    height: 135,
    nextSlotIndex: 1,
  });
  expect(planMoodboardSlot({ ...input, slotIndex: 1 })).toEqual({
    x: 410,
    y: 220,
    width: 270,
    height: 135,
    nextSlotIndex: 2,
  });
});

test("image import metadata validates timestamps, bounded URLs, titles, and colors", () => {
  const capturedAt = "2026-04-15T10:00:00Z";
  const metadata = {
    capturedAt,
    sourceUrl: "https://example.test/image.png",
    pageUrl: "http://example.test/board",
    pageTitle: "  Board  ",
    dominantColors: ["#AAbbCC"],
  };
  expect(imageImportMetadata.parse(metadata)).toEqual({ ...metadata, pageTitle: "Board" });
  expect(imageImportMetadata.parse({ capturedAt })).toEqual({ capturedAt });
  for (const invalid of [
    { sourceUrl: "file:///image.png" },
    { pageUrl: `https://example.test/${"a".repeat(2048)}` },
    { pageTitle: " " },
    { pageTitle: "a".repeat(301) },
    { capturedAt: "yesterday" },
    { dominantColors: ["#abc"] },
    { dominantColors: Array(6).fill("#112233") },
  ]) {
    expect(imageImportMetadata.safeParse({ ...metadata, ...invalid }).success).toBe(false);
  }
});

test("STT config defaults and normalizes blank optional settings", () => {
  const config = envSchema.parse({
    STT_ENDPOINT_URL: " ",
    STT_API_KEY: " ",
    STT_LANGUAGE: "",
    STT_TIMEOUT_MS: "",
  });
  expect(config.STT_ENDPOINT_URL).toBeUndefined();
  expect(config.STT_API_KEY).toBeUndefined();
  expect(config.STT_LANGUAGE).toBeUndefined();
  expect(config.STT_MODEL).toBe("whisper-1");
  expect(config.STT_TIMEOUT_MS).toBe(30000);
});

test("STT config validates protocol, language and timeout bounds", () => {
  const valid = {
    STT_ENDPOINT_URL: "https://example.test/transcribe",
    STT_API_KEY: "example-key",
    STT_LANGUAGE: "de-DE",
    STT_MODEL: "speech-model",
  };
  expect(envSchema.parse({ ...valid, STT_TIMEOUT_MS: "1000" })).toMatchObject({
    ...valid,
    STT_TIMEOUT_MS: 1000,
  });
  expect(envSchema.parse({ ...valid, STT_TIMEOUT_MS: "120000" }).STT_TIMEOUT_MS).toBe(120000);
  for (const invalid of [
    { STT_ENDPOINT_URL: "ftp://example.test/stt" },
    { STT_LANGUAGE: "english" },
    { STT_LANGUAGE: "de-DE-extra" },
    { STT_TIMEOUT_MS: "999" },
    { STT_TIMEOUT_MS: "120001" },
    { STT_TIMEOUT_MS: "1000.5" },
  ]) {
    expect(envSchema.safeParse({ ...valid, ...invalid }).success).toBe(false);
  }
});
