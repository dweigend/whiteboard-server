import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { liveElement } from "@whiteboard/shared";
import { WhiteboardClient } from "@whiteboard/shared/client";
import { startServer } from "../../server/src/server";
import { convertDocument, flattenRichText, type importDocuments, parseTldraw } from "../src/index";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const richText = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Hello" },
        { type: "hardBreak" },
        { type: "text", text: "world" },
      ],
    },
    { type: "paragraph", content: [{ type: "text", text: "Second paragraph" }] },
  ],
};

function drawPath(dim: 2 | 3) {
  const bytes = Buffer.alloc(dim * 6);
  bytes.writeFloatLE(1, 0);
  bytes.writeFloatLE(2, 4);
  if (dim === 3) bytes.writeFloatLE(0.5, 8);
  bytes.writeUInt16LE(0x4200, dim * 4); // +3
  bytes.writeUInt16LE(0xc000, dim * 4 + 2); // -2
  if (dim === 3) bytes.writeUInt16LE(0x3400, dim * 4 + 4); // +0.25
  return bytes.toString("base64");
}

function fixture(src = `data:image/png;base64,${png.toString("base64")}`) {
  const shape = (id: string, type: string, props: object, position: object = {}) => ({
    id,
    type,
    typeName: "shape",
    parentId: "page:a",
    x: 0,
    y: 0,
    rotation: 0,
    props,
    ...position,
  });
  return {
    tldrawFileFormatVersion: 1,
    schema: { schemaVersion: 2 },
    records: [
      { id: "document:document", typeName: "document", name: "Synthetic board import" },
      { id: "page:a", typeName: "page", name: "First", index: "a1" },
      { id: "page:b", typeName: "page", name: "Second", index: "a2" },
      { id: "asset:png", typeName: "asset", type: "image", props: { src } },
      shape(
        "frame",
        "frame",
        { w: 200, h: 150, name: "Rotated" },
        { x: 100, y: 200, rotation: Math.PI / 2, index: "a1" },
      ),
      shape("group", "group", {}, { parentId: "frame", x: 10, y: 20, rotation: Math.PI / 2 }),
      shape(
        "box",
        "geo",
        { geo: "rectangle", w: 20, h: 10, richText },
        { parentId: "group", x: 4, y: 6 },
      ),
      shape("triangle", "geo", { geo: "triangle", w: 50, h: 30 }, { x: 400, y: 200, index: "a2" }),
      shape(
        "arrow",
        "arrow",
        { start: { x: 0, y: 0 }, end: { x: 400, y: 200 }, richText },
        { index: "a3" },
      ),
      {
        id: "bind-start",
        typeName: "binding",
        type: "arrow",
        fromId: "arrow",
        toId: "box",
        props: { terminal: "start" },
      },
      {
        id: "bind-end",
        typeName: "binding",
        type: "arrow",
        fromId: "arrow",
        toId: "triangle",
        props: { terminal: "end", normalizedAnchor: { x: 1, y: 0.5 } },
      },
      shape(
        "draw",
        "draw",
        {
          isPen: true,
          segments: [
            { path: drawPath(3) },
            { path: drawPath(2), dim: 2 },
            { path: "corrupt", points: [{ x: 8, y: 3, z: 0.5 }] },
          ],
        },
        { index: "a4" },
      ),
      shape("bookmark", "bookmark", {}, { index: "a5" }),
      shape(
        "image",
        "image",
        { assetId: "asset:png", w: 30, h: 20, crop: { x: 0.1 } },
        { parentId: "page:b" },
      ),
      shape("text", "text", { richText }, { parentId: "page:b" }),
      shape("sticky", "note", { text: "Legacy text" }, { parentId: "page:b" }),
    ],
  };
}

function zip(entries: Record<string, Buffer>, declaredSizes: Record<string, number> = {}) {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let size = 0;
  for (const [name, content] of Object.entries(entries)) {
    const filename = Buffer.from(name);
    const declaredSize = declaredSizes[name] ?? content.length;
    const compressed = deflateRawSync(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(content), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(declaredSize, 22);
    header.writeUInt16LE(filename.length, 26);
    chunks.push(header, filename, compressed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc32(content), 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(declaredSize, 24);
    entry.writeUInt16LE(filename.length, 28);
    entry.writeUInt32LE(size, 42);
    central.push(entry, filename);
    size += header.length + filename.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(
    central.reduce((total, entry) => total + entry.length, 0),
    12,
  );
  end.writeUInt32LE(size, 16);
  return Buffer.concat([...chunks, ...central, end]);
}

const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const zipFixture = () =>
  zip({ "document.json": json(fixture("assets/pixel.png")), "assets/pixel.png": png });

test("validates the file version, ZIP integrity and document records", () => {
  const input = fixture();
  expect(() => parseTldraw(json({ ...input, tldrawFileFormatVersion: 2 }), ".tldr")).toThrow(
    "Unsupported tldraw file format version",
  );
  expect(() => parseTldraw(json({ ...input, schema: { schemaVersion: 3 } }), ".tldr")).toThrow(
    "Unsupported tldraw schema version",
  );
  expect(() =>
    parseTldraw(json({ ...input, records: [input.records[0], input.records[0]] }), ".tldr"),
  ).toThrow("Duplicate source record ID");
  expect(() => parseTldraw(zip({ "other.json": json(input) }), ".tldraw")).toThrow(
    "Missing document.json",
  );
  const invalid = zipFixture();
  const centralOffset = invalid.readUInt32LE(invalid.length - 6);
  invalid.writeUInt32LE(0, centralOffset + 16);
  expect(() => parseTldraw(invalid, ".tldraw")).toThrow("Corrupt ZIP entry");
});

test("bounds inflation by the declared ZIP member size", () => {
  const document = json(fixture());
  const underDeclared = zip(
    { "document.json": Buffer.concat([document, Buffer.alloc(1024 * 1024, 0x20)]) },
    { "document.json": document.length },
  );
  expect(() => parseTldraw(underDeclared, ".tldraw")).toThrow(
    `Buffer larger than ${document.length} bytes`,
  );

  const overLimit = zip(
    { "document.json": json(fixture()) },
    { "document.json": 128 * 1024 * 1024 + 1 },
  );
  expect(() => parseTldraw(overLimit, ".tldraw")).toThrow(
    "ZIP entry exceeds size limit: document.json",
  );
});

test("rejects traversal paths and truncated ZIP archives", () => {
  const traversal = zip({ "document.json": json(fixture()), "../evil": png });
  expect(() => parseTldraw(traversal, ".tldraw")).toThrow("Invalid ZIP entry path: ../evil");
  expect(() => parseTldraw(zipFixture().subarray(0, -1), ".tldraw")).toThrow(
    "Missing ZIP central directory",
  );
});

function addImage(input: ReturnType<typeof fixture>, id: string, assetId: string) {
  input.records.push({
    id,
    typeName: "shape",
    type: "image",
    parentId: "page:a",
    x: 0,
    y: 0,
    rotation: 0,
    props: { assetId },
  });
}

test("aborts conversion when document and referenced assets exceed the cumulative ZIP budget", async () => {
  const input = fixture("assets/pixel.png");
  input.records.push({
    id: "asset:second",
    typeName: "asset",
    type: "image",
    props: { src: "assets/second.png" },
  });
  addImage(input, "second-image", "asset:second");
  const document = json(input);
  const archive = zip({
    "document.json": document,
    "assets/pixel.png": png,
    "assets/second.png": png,
  });
  const total = document.length + 2 * png.length;
  const exact = parseTldraw(archive, ".tldraw", { maxZipDecompressedBytes: total });
  expect((await convertDocument(exact)).report.resolvedAssetRecords).toBe(2);

  const short = parseTldraw(archive, ".tldraw", { maxZipDecompressedBytes: total - 1 });
  await expect(convertDocument(short)).rejects.toThrow(
    "ZIP exceeds cumulative decompression limit",
  );
});

test("reads only referenced asset members once across shapes, pages and asset IDs", async () => {
  const input = fixture("assets/pixel.png");
  input.records.push(
    { id: "asset:alias", typeName: "asset", type: "image", props: { src: "./assets/pixel.png" } },
    { id: "asset:unused", typeName: "asset", type: "image", props: { src: "assets/unused.png" } },
  );
  addImage(input, "same-asset", "asset:png");
  addImage(input, "same-member", "asset:alias");
  const document = json(input);
  const archive = zip({
    "document.json": document,
    "assets/pixel.png": png,
    "assets/unused.png": png,
  });
  const parsed = parseTldraw(archive, ".tldraw", {
    maxZipDecompressedBytes: document.length + png.length,
  });
  const readAsset = parsed.readAsset;
  const paths: string[] = [];
  const converted = await convertDocument({
    ...parsed,
    readAsset(path) {
      paths.push(path);
      return readAsset?.(path);
    },
  });
  expect(paths).toEqual(["assets/pixel.png"]);
  expect(converted.report.assetRecords).toBe(3);
  expect(converted.report.resolvedAssetRecords).toBe(2);
  expect(converted.assets.size).toBe(1);
  const images = converted.boards.flatMap(({ elements }) =>
    elements.filter(({ type }) => type === "image"),
  );
  expect(images).toHaveLength(3);
  const asset = [...converted.assets.values()][0];
  if (!asset) throw new Error("Missing mapped asset");
  for (const image of images) expect(image.fileId).toBe(asset.hash);
  expect(await asset.read()).toEqual(png);
});

test("maps hierarchy, bindings, rich text, assets and both draw encodings", async () => {
  const parsed = parseTldraw(json(fixture()), ".tldr");
  const converted = await convertDocument(parsed);
  const [a, b] = converted.boards;
  if (!a || !b) throw new Error("Missing converted boards");
  expect([a.name, b.name]).toEqual(["First", "Second"]);
  expect(flattenRichText(richText)).toBe("Hello\nworld\nSecond paragraph");
  expect(flattenRichText(null, "plain")).toBe("plain");
  const frame = a.elements.find((el) => el.type === "frame");
  const box = a.elements.find((el) => el.id === a.sources.box?.[0]);
  const arrow = a.elements.find((el) => el.type === "arrow");
  if (!frame || !box || !arrow) throw new Error("Missing mapped frame, box or arrow");
  const triangle = a.sources.triangle?.[0];
  const assetHash = [...converted.assets.keys()][0];
  if (!triangle || !assetHash) throw new Error("Missing mapped triangle or asset");
  expect(frame?.name).toBe("Rotated");
  expect(box?.frameId).toBe(frame?.id);
  expect(box?.groupIds).toHaveLength(1);
  expect(box?.angle).toBeCloseTo(Math.PI);
  expect(box?.x).toBeCloseTo(56);
  expect(box?.y).toBeCloseTo(194);
  expect(arrow?.startBinding?.elementId).toBe(box?.id);
  expect(arrow?.endBinding?.elementId).toBe(triangle);
  expect(box?.boundElements).toEqual(expect.arrayContaining([{ id: arrow?.id, type: "arrow" }]));
  expect(a.elements.find(({ id }) => id === a.sources.box?.[1])?.text).toBe(
    flattenRichText(richText),
  );
  const draw = a.elements.find((el) => el.type === "freedraw");
  expect(draw?.points).toEqual([
    [0, 0],
    [3, -2],
    [0, 0],
    [3, -2],
    [7, 1],
  ]);
  expect(draw?.pressures).toEqual([0.5, 0.75, 0.5, 0.5, 0.5]);
  expect(b.elements.find(({ type }) => type === "image")?.fileId).toBe(assetHash);
  expect(b.elements.find(({ id }) => id === b.sources.sticky?.[0])?.backgroundColor).toBe(
    "#fff3a3",
  );
  expect(converted.report.issues.map(({ code }) => code)).toEqual(
    expect.arrayContaining([
      "rich-text-plaintext",
      "draw-path-fallback",
      "geo-fallback",
      "image-crop",
      "unsupported-shape",
    ]),
  );
  for (const { elements } of converted.boards) {
    for (const element of elements) expect(liveElement.safeParse(element).success).toBe(true);
  }
  const archived = await convertDocument(parseTldraw(zipFixture(), ".tldraw"));
  expect([...archived.assets.keys()]).toEqual([...converted.assets.keys()]);
});

test("dry-runs the CLI offline and imports both formats through the live HTTP API idempotently", async () => {
  const directory = await mkdtemp(join(tmpdir(), "whiteboard-import-test-"));
  const files = [join(directory, "document.tldr"), join(directory, "document.tldraw")];
  const server = startServer({
    DATA_DIR: join(directory, "server"),
    PORT: "0",
    AUTH_MODE: "token",
    WHITEBOARD_API_TOKEN: "importer-integration-token",
  });
  try {
    await Promise.all([
      writeFile(files[0] ?? "", json(fixture())),
      writeFile(files[1] ?? "", zipFixture()),
    ]);
    const client = new WhiteboardClient({
      url: server.url.origin,
      token: "importer-integration-token",
    });
    const run = async (file: string, ...args: string[]) => {
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "../src/bin.ts"), ...args, file],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (status !== 0) throw new Error(stderr);
      return JSON.parse(stdout) as Awaited<ReturnType<typeof importDocuments>>;
    };
    for (const file of files) {
      const before = await client.listProjects();
      const dry = await run(file, "--dry-run", "--url", "http://127.0.0.1:1");
      expect(dry.project.targetId).toBeNull();
      expect(dry.boards).toHaveLength(2);
      expect(dry.assets.uniqueReferenced).toBe(1);
      expect(dry.assets.uploads).toBe(0);
      expect(await client.listProjects()).toEqual(before);

      const args = ["--url", server.url.origin, "--token", "importer-integration-token"];
      const first = await run(file, ...args);
      const projectId = first.project.targetId;
      if (!projectId) throw new Error("Missing imported project");
      for (const board of first.boards) {
        if (!board.targetId) throw new Error("Missing imported board");
        const scene = await client.getBoard(board.targetId);
        expect(board.revision).toBe(1);
        expect(scene.elements).toHaveLength(board.elementCount);
        for (const element of scene.elements)
          expect(liveElement.safeParse(element).success).toBe(true);
        const image = scene.elements.find(({ isDeleted, type }) => !isDeleted && type === "image");
        if (image && !image.isDeleted && image.fileId) {
          expect(await client.downloadAsset(image.fileId)).toEqual(new Uint8Array(png));
        }
      }
      const repeat = await run(file, ...args);
      expect(repeat.project.targetId).toBe(projectId);
      expect(repeat.boards.map(({ targetId }) => targetId)).toEqual(
        first.boards.map(({ targetId }) => targetId),
      );
      expect(repeat.boards.map(({ revision, replayed }) => [revision, replayed])).toEqual([
        [1, true],
        [1, true],
      ]);
      expect(await client.listBoards({ projectId })).toHaveLength(2);
      expect(
        (await client.listProjects()).filter(({ slug }) => slug === first.project.slug),
      ).toHaveLength(1);
    }
  } finally {
    await server.stop();
    await rm(directory, { force: true, recursive: true });
  }
});
