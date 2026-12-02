import { expect, test } from "bun:test";
import { allowsCredentialedRetry } from "./image-origin.js";
import manifest from "./manifest.json";
import {
  clampCropRect,
  clampMoodboardMaxEdge,
  decodeBase64,
  defaults,
  encodeBase64,
  normalizeOrigin,
  pickBestImageUrl,
  selectCandidateImage,
} from "./shared.js";

const packageRoot = import.meta.dir;
const asset = (path) => Bun.file(`${packageRoot}/${path}`);

test("the MV3 manifest declares its permissions, actions, and shipped assets", async () => {
  expect(manifest.manifest_version).toBe(3);
  expect(manifest.name).toBe("Whiteboard Collector");
  expect(manifest.version).toBe("0.1.0");
  expect(manifest.permissions).toEqual([
    "activeTab",
    "tabs",
    "storage",
    "contextMenus",
    "scripting",
  ]);
  expect(manifest.optional_host_permissions).toEqual(["https://*/*", "http://*/*"]);
  expect(manifest.background).toEqual({ service_worker: "background.js", type: "module" });
  expect(
    Object.fromEntries(
      Object.entries(manifest.commands).map(([id, entry]) => [id, entry.suggested_key.default]),
    ),
  ).toEqual({
    "toggle-board-mode": "Alt+Shift+B",
    "switch-to-board": "Alt+Shift+W",
    "capture-region": "Alt+Shift+C",
  });
  const popup = await asset(manifest.action.default_popup).text();
  const files = new Set([
    manifest.action.default_popup,
    manifest.background.service_worker,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    ...manifest.web_accessible_resources.flatMap((entry) => entry.resources),
    ...[...popup.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map(([, path]) => path),
    "content-source.js",
    "content-bridge.js",
  ]);
  for (const file of files) expect(await asset(file).exists()).toBe(true);
  for (const [size, path] of Object.entries(manifest.icons)) {
    const png = new DataView(await asset(path).arrayBuffer());
    expect(png.getUint32(0)).toBe(0x89504e47);
    expect([png.getUint32(16), png.getUint32(20)]).toEqual([Number(size), Number(size)]);
  }
});

test("normalizes exact HTTP origins and rejects unsupported URLs", () => {
  expect(normalizeOrigin(" HTTPS://Board.Example.com:443/boards/example?tab=1#item ")).toBe(
    "https://board.example.com",
  );
  expect(normalizeOrigin("http://127.0.0.1:3000/boards/default")).toBe("http://127.0.0.1:3000");
  for (const value of [
    "",
    "board.example.com",
    "file:///test",
    "data:image/png;base64,abc",
    "ftp://example.com",
    "https://user:pass@example.com",
  ]) {
    expect(normalizeOrigin(value)).toBeNull();
  }
});

test("picks the largest srcset width and resolves relative URLs without splitting commas in paths", () => {
  expect(
    pickBestImageUrl({
      baseUrl: "https://moodboard.example.com/sets/page",
      src: "fallback.png",
      srcset: "./small.png 400w, ../large,photo.png 1400w, //cdn.example.com/medium.png 800w",
    }),
  ).toBe("https://moodboard.example.com/large,photo.png");
});

test("picks the largest valid density and falls back to currentSrc and src", () => {
  const baseUrl = "https://site.example.com/page";
  expect(
    pickBestImageUrl({
      baseUrl,
      srcset:
        "/small.png, /middle.png 1.5x, /large.png 2x, data:image/png;base64,abcd 4x, /bad.png 7x extra",
    }),
  ).toBe("https://site.example.com/large.png");
  expect(
    pickBestImageUrl({
      baseUrl,
      srcset: "/bad.png 1.2w",
      currentSrc: "/current.png",
      src: "/fallback.png",
    }),
  ).toBe("https://site.example.com/current.png");
  expect(
    pickBestImageUrl({
      baseUrl,
      currentSrc: "blob:https://site.example.com/test",
      src: "/fallback.png",
    }),
  ).toBe("https://site.example.com/fallback.png");
  expect(pickBestImageUrl({ src: "data:image/png;base64,abc" })).toBeNull();
});

test("selects the largest visible viable image and skips icons and SVG data spacers", () => {
  const src = "https://cdn.example.com/image.png";
  const banner = { src, width: 250, height: 35 };
  const largest = { src, width: 300, height: 240 };
  const candidates = [
    { src, width: 47, height: 47 },
    { src, width: 600, height: 400, visible: false },
    { ...largest, width: 1800, currentSrc: "data:image/svg+xml,%3Csvg%3E" },
    { ...largest, width: 1800, src: "blob:https://cdn.example.com/test" },
    banner,
    largest,
  ];
  expect(selectCandidateImage(candidates)).toBe(largest);
  expect(selectCandidateImage(candidates.slice(0, 4))).toBeNull();
  expect(selectCandidateImage([banner])).toBe(banner);
});

test("clamps both crop edges before applying fractional device scale", () => {
  const viewport = { width: 100, height: 75 };
  expect(clampCropRect({ x: -4, y: 30, width: 117, height: 60 }, viewport, 2)).toEqual({
    x: 0,
    y: 60,
    width: 200,
    height: 90,
  });
  expect(clampCropRect({ x: 2.2, y: 3.2, width: 4.1, height: 4 }, viewport, 1.5)).toEqual({
    x: 3,
    y: 5,
    width: 6,
    height: 6,
  });
  expect(clampCropRect({ x: 30, y: 20, width: -10, height: -8 }, viewport, 1)).toEqual({
    x: 20,
    y: 12,
    width: 10,
    height: 8,
  });
  expect(clampCropRect({ x: 101, y: 0, width: 10, height: 20 }, viewport, 2)).toBeNull();
  expect(clampCropRect({ x: 0, y: 0, width: 1, height: 1 }, viewport, Number.NaN)).toBeNull();
});

test("collector examples and runtime files contain no private configuration", async () => {
  const markers = [
    /\/(?:home|Users)\/[\w.-]+\//i,
    /\.tail[\w-]+\.ts\.net\b/i,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  ];
  for (const file of [
    "README.md",
    "manifest.json",
    "background.js",
    "shared.js",
    "content-source.js",
    "content-bridge.js",
    "popup.html",
    "popup.css",
    "popup.js",
  ]) {
    const content = await asset(file).text();
    for (const marker of markers) expect(content).not.toMatch(marker);
  }
  const repo = `${packageRoot}/../..`;
  const ignored = [
    ".env",
    ".env.production",
    ".envrc",
    "settings.local.json",
    "docker/compose.override.yml",
    "tls/server.pem",
    "tls/server.key",
    "tls/server.crt",
    "data/board.json",
    "backups/export.json",
  ];
  const checkIgnore = (...files) =>
    Bun.spawnSync(["git", "check-ignore", "--no-index", ...files], { cwd: repo });
  const result = checkIgnore(...ignored);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim().split("\n")).toEqual(ignored);
  expect(checkIgnore(".env.example").exitCode).toBe(1);
});

test("the image size setting clamps old values to the supported range", () => {
  expect(defaults.maxEdge).toBe(420);
  expect(clampMoodboardMaxEdge(1600)).toBe(420);
  expect(clampMoodboardMaxEdge(50)).toBe(120);
  expect(clampMoodboardMaxEdge(undefined)).toBe(420);
});

test("standard base64 round-trips bytes across chunk boundaries", () => {
  for (const length of [0, 1, 2, 3, 24_575, 24_576, 24_577, 70_001]) {
    const bytes = Uint8Array.from({ length }, (_, index) => index % 256);
    const encoded = encodeBase64(bytes);
    expect(encoded).toBe(Buffer.from(bytes).toString("base64"));
    expect(decodeBase64(encoded)).toEqual(bytes);
  }
});

test("credentialed retries stay strictly on the source tab's origin", () => {
  expect(allowsCredentialedRetry("http://127.0.0.1:3000/image", defaults.whiteboardOrigin)).toBe(
    true,
  );
  expect(
    allowsCredentialedRetry("https://app.example.com/media/1", "https://app.example.com/a"),
  ).toBe(true);
  expect(allowsCredentialedRetry("https://cdn.example.com/a", "https://app.example.com/a")).toBe(
    false,
  );
  expect(allowsCredentialedRetry("https://other.github.io/a", "https://example.github.io")).toBe(
    false,
  );
  expect(allowsCredentialedRetry("http://app.example.com/a", "https://app.example.com/a")).toBe(
    false,
  );
  expect(allowsCredentialedRetry("https://example.com/a", undefined)).toBe(false);
});
