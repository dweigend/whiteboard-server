import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASSET_LIMIT,
  FEEDBACK_PNG_LIMIT,
  REST_LIMIT,
  WS_LIMIT,
  ack,
  agentBatchResult,
  boardComment,
  boardElementsPage,
  boardMetadata,
  boardSummary,
  feedbackDelivery,
  feedbackEnvelope,
  originOf,
  project,
  scene,
  serverEvent,
} from "@whiteboard/shared";
import type { Element } from "@whiteboard/shared";
import { Assets, restoreBackup } from "../src/assets";
import { databaseName, openDatabase } from "../src/database";
import { readFeedback } from "../src/feedback-upload";
import { contentLength } from "../src/http-body";
import { sniffImage } from "../src/image-header";
import { startServer } from "../src/server";

const token = { Authorization: "Bearer integration-token" };
const stop: Array<() => Promise<unknown>> = [];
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
const geometry = { ...rendering, x: 0, y: 0, width: 20, height: 20, groupIds: [] };
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8"><rect width="12" height="8"/></svg>';

afterEach(async () => {
  for (const cleanup of stop.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "whiteboard-test-"));
  stop.push(() => rm(root, { force: true, recursive: true }));
  return root;
}

function launch(directory: string, override: Record<string, string> = {}) {
  const instance = startServer({
    DATA_DIR: directory,
    PORT: "0",
    AUTH_MODE: "token",
    WHITEBOARD_API_TOKEN: "integration-token",
    ...override,
  });
  let running = true;
  const shutdown = async () => {
    if (!running) return;
    running = false;
    await instance.stop();
  };
  stop.push(shutdown);
  const base = instance.url.origin;
  const path = "/api/boards/default";
  const get = (route = path) => fetch(base + route, { headers: token });
  const post = (route: string, body: unknown) =>
    fetch(base + route, {
      method: "POST",
      headers: { ...token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  return {
    instance,
    shutdown,
    base,
    path,
    get,
    post,
    patch: (route: string, body: unknown) =>
      fetch(base + route, {
        method: "PATCH",
        headers: { ...token, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    remove: (route: string) => fetch(base + route, { method: "DELETE", headers: token }),
    snapshot: async () => scene.parse(await (await get()).json()),
  };
}

async function browserIdentity(base: string) {
  const response = await fetch(`${base}/api/session`, {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ token: "integration-token" }),
  });
  expect(response.status).toBe(204);
  const cookie = response.headers.get("set-cookie");
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("SameSite=Lax");
  return cookie?.split(";")[0] ?? "";
}

async function connect(base: string, revision: number, cookie: string) {
  const url = `${base.replace("http", "ws")}/api/boards/default/ws?revision=${revision}`;
  // Bun supports custom upgrade headers in addition to the DOM constructor overload.
  const Client = WebSocket as unknown as new (
    url: string,
    options: { headers: HeadersInit },
  ) => WebSocket;
  const ws = new Client(url, { headers: { Origin: base, Cookie: cookie } });
  const frames: string[] = [];
  stop.push(async () => ws.close());
  ws.addEventListener("message", ({ data }) => frames.push(String(data)));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket did not connect")), {
      once: true,
    });
  });
  return {
    ws,
    send(batchId: string, baseRevision: number, elements: Element[]) {
      ws.send(JSON.stringify({ batchId, baseRevision, senderClientId: "browser", elements }));
    },
    async next(type: ReturnType<typeof serverEvent.parse>["type"]) {
      for (let attempt = 0; attempt < 400; attempt++) {
        const payload = frames.shift();
        if (payload) {
          expect(payload).not.toContain(";base64,");
          const frame = serverEvent.parse(JSON.parse(payload));
          expect(frame.type).toBe(type);
          return frame;
        }
        await Bun.sleep(5);
      }
      throw new Error(`Timed out waiting for ${type}`);
    },
  };
}

test("loopback bind and proxy configuration failures precede startup", () => {
  expect(() => startServer({ AUTH_MODE: "none", HOST: "0.0.0.0" })).toThrow("loopback");
  expect(() => startServer({ AUTH_MODE: "proxy-header", ALLOWED_PROXY_USERS: "  " })).toThrow(
    "TRUSTED_PROXY_IPS",
  );
  expect(() => startServer({ AUTH_MODE: "token" })).toThrow("WHITEBOARD_API_TOKEN");
});

test("Host, bearer, cookie Origin and WebSocket Origin checks", async () => {
  const { base, path } = launch(await fixture());
  const cookie = await browserIdentity(base);
  const req = (route: string, headers: HeadersInit, method = "GET") =>
    fetch(base + route, { headers, method });
  expect((await req("/healthz", { Host: "untrusted.invalid" })).status).toBe(200);
  expect((await req("/", { Host: "untrusted.invalid" })).status).toBe(403);
  expect((await req(path, { ...token, Host: "untrusted.invalid" })).status).toBe(403);
  expect((await req(path, { Authorization: "Bearer invalid" })).status).toBe(401);
  expect((await req(path, { Cookie: cookie })).status).toBe(200);
  expect(
    (await req(`${path}/sync`, { Cookie: cookie, Origin: "https://untrusted.invalid" }, "POST"))
      .status,
  ).toBe(403);
  const invalidHeaders: Record<string, string>[] = [
    { Origin: "https://untrusted.invalid" },
    { Origin: base, Host: "untrusted.invalid" },
  ];
  for (const headers of invalidHeaders) {
    expect(
      (await req(`${path}/ws`, { Cookie: cookie, Upgrade: "websocket", ...headers })).status,
    ).toBe(403);
  }
  const proxied = launch(join(await fixture(), "proxy"), {
    AUTH_MODE: "proxy-header",
    TRUSTED_PROXY_IPS: "127.0.0.1",
    ALLOWED_PROXY_USERS: "operator",
  });
  const proxyReq = (headers: HeadersInit, route = path, method = "GET") =>
    fetch(proxied.base + route, { headers, method });
  expect(
    (await proxyReq({ "X-Whiteboard-User": "other", "X-Forwarded-For": "127.0.0.1" })).status,
  ).toBe(401);
  expect((await proxyReq({ "X-Whiteboard-User": "operator" })).status).toBe(200);
  expect((await proxyReq({ "X-Whiteboard-User": "operator" }, `${path}/sync`, "POST")).status).toBe(
    403,
  );
  const blockedProxy = launch(await fixture(), {
    AUTH_MODE: "proxy-header",
    TRUSTED_PROXY_IPS: "192.0.2.4",
    ALLOWED_PROXY_USERS: "operator",
  });
  expect(
    (
      await fetch(blockedProxy.base + path, {
        headers: {
          "X-Whiteboard-User": "operator",
          "X-Forwarded-For": "192.0.2.4",
        },
      })
    ).status,
  ).toBe(401);
});

test("streamed assets reject invalid types, pixel and byte limits before commit", async () => {
  const { base, get } = launch(await fixture());
  const png = Buffer.from([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 39, 16, 0, 0, 39, 16, 8, 2,
    0, 0, 0, 0, 0, 0, 0,
  ]);
  const upload = (body: BodyInit) =>
    fetch(`${base}/api/assets`, { method: "POST", headers: token, body });
  expect((await upload(png)).status).toBe(413);
  expect((await upload("<html/>")).status).toBe(400);
  expect((await upload(new Uint8Array(ASSET_LIMIT + 1))).status).toBe(413);
  expect((await upload(new Uint8Array(REST_LIMIT + 1))).status).toBe(413);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of svg.match(/.{1,7}/g) ?? [])
        controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  const response = await upload(stream);
  expect(response.status).toBe(201);
  const data = (await response.json()) as { sha256: string };
  const blob = await get(`/api/assets/${data.sha256}`);
  expect(blob.headers.get("content-type")).toBe("image/svg+xml");
  expect(blob.headers.get("x-content-type-options")).toBe("nosniff");
  expect(blob.headers.get("content-security-policy")).toBe(
    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  );
  expect(blob.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(await blob.text()).toBe(svg);
});

test("two browsers and an agent reconcile, fall back, restore, reconnect and survive restart with backup", async () => {
  const directory = await fixture();
  const app = launch(directory);
  const { base, path, post, snapshot } = app;
  const cookie = await browserIdentity(base);
  const one = await connect(base, 0, cookie);
  const two = await connect(base, 0, cookie);
  const asset = await fetch(`${base}/api/assets`, { method: "POST", headers: token, body: svg });
  const { sha256 } = (await asset.json()) as { sha256: string };
  expect(asset.status).toBe(201);
  const initialCommand = {
    baseRevision: 0,
    idempotencyKey: "create",
    operations: [
      { type: "frame", id: "frame" },
      { type: "box", id: "left", x: 10, y: 30, text: "Start", frameId: "frame" },
      { type: "box", id: "right", x: 180, y: 30 },
      { type: "arrow", id: "arrow", x: 170, y: 40, width: 10, startId: "left", endId: "right" },
      { type: "image", id: "image", x: 100, y: 100, fileId: sha256 },
    ],
  };
  const initial = await post(`${path}/batches`, initialCommand);
  expect(initial.status).toBe(200);
  expect(await one.next("delta")).toMatchObject({ revision: 1 });
  expect(await two.next("delta")).toMatchObject({ revision: 1 });
  const before = await snapshot();
  const left = before.elements.find((el) => el.id === "left");
  expect(left).toMatchObject({
    boundElements: [
      { id: "arrow", type: "arrow" },
      { id: "left_text", type: "text" },
    ],
  });
  if (!left) throw new Error("Missing box");
  const high = { ...left, x: 50, version: left.version + 1, versionNonce: 553 };
  const low = {
    ...high,
    x: 10,
    versionNonce: 13,
    customData: { whiteboard: { layerId: "notes" }, unknown: { ok: true } },
  };
  one.send("high", 1, [high]);
  expect(await one.next("ack")).toMatchObject({ revision: 2, accepted: ["left"] });
  await two.next("delta");
  // A stale agent batch races the other browser's equal-version update.
  const stale = post(`${path}/batches`, {
    baseRevision: 1,
    idempotencyKey: "stale",
    operations: [{ type: "delete", id: "image" }],
  });
  two.send("low", 1, [low]);
  const conflict = await stale;
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    currentRevision: expect.any(Number),
    currentElements: expect.any(Array),
  });
  expect(await two.next("ack")).toMatchObject({ revision: 3, accepted: ["left"] });
  await one.next("delta");
  one.send("lose", 3, [high]);
  expect(await one.next("ack")).toMatchObject({
    revision: 3,
    accepted: [],
    canonicalElements: [low],
  });

  const right = before.elements.find((el) => el.id === "right");
  if (!right) throw new Error("Missing test shape");
  const agentEdit = {
    idempotencyKey: "checkpoint",
    operations: [
      {
        type: "raw",
        id: right.id,
        expectedVersion: right.version,
        element: { ...right, x: 300, version: right.version + 1 },
      },
    ],
  };
  const edit = await post(`${path}/batches`, agentEdit);
  expect(edit.status).toBe(200);
  await one.next("delta");
  await two.next("delta");
  expect(await (await post(`${path}/batches`, agentEdit)).json()).toEqual({
    ...(await edit.json()),
    replayed: true,
  });
  const snapshots = (await (await app.get(`${path}/snapshots`)).json()) as {
    id: string;
    revision: number;
  }[];
  const checkpoint = snapshots.find(({ revision }) => revision === 3);
  if (!checkpoint) throw new Error("Missing restore point");

  const big = {
    batchId: "oversize",
    senderClientId: "browser",
    baseRevision: 4,
    elements: [
      {
        id: "big",
        ...geometry,
        isDeleted: false,
        type: "rectangle",
        version: 1,
        versionNonce: 0,
        customData: { padding: "z".repeat(WS_LIMIT) },
      },
    ],
  };
  expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(WS_LIMIT);
  const fallback = await post(`${path}/sync`, big);
  expect(fallback.status).toBe(200);
  expect(ack.parse(await fallback.json())).toMatchObject({ batchId: big.batchId, revision: 5 });
  expect(await one.next("sync_required")).toMatchObject({ revision: 5 });
  expect(await two.next("sync_required")).toMatchObject({ revision: 5 });
  expect((await snapshot()).elements.find((el) => el.id === "big")?.customData?.padding).toBe(
    big.elements[0]?.customData.padding,
  );

  two.ws.close();
  const restored = await post(`${path}/snapshots/${checkpoint.id}/restore`, {
    expectedRevision: 5,
    idempotencyKey: "restore",
  });
  expect(restored.status).toBe(200);
  expect(await one.next("delta")).toMatchObject({ revision: 6 });
  const recovered = await snapshot();
  expect(recovered.elements.find((el) => el.id === "left")).toMatchObject({
    x: 10,
    version: low.version + 1,
    customData: low.customData,
  });
  expect(recovered.tombstones).toContainEqual({
    id: "big",
    version: 2,
    versionNonce: 0,
    isDeleted: true,
    deletedAt: expect.any(Number),
    deletedRevision: 6,
  });
  const reconnect = await connect(base, 5, cookie);
  expect(await reconnect.next("sync_required")).toMatchObject({ revision: 6 });
  reconnect.send("stale-big", 5, [
    { ...geometry, id: "big", isDeleted: false, type: "rectangle", version: 3, versionNonce: 0 },
  ]);
  expect(await reconnect.next("ack")).toMatchObject({
    accepted: [],
    canonicalElements: recovered.tombstones,
  });

  const orphan = await fetch(`${base}/api/assets`, {
    method: "POST",
    headers: token,
    body: svg.replace('width="12"', 'width="13"'),
  });
  const orphanHash = ((await orphan.json()) as { sha256: string }).sha256;
  const gcTime = Date.now() + 7200_000;
  const backup = join(directory, "backup");
  const pending = app.instance.assets.backup(backup);
  expect(app.instance.assets.collect(gcTime)).toBe(0);
  const collector = setInterval(() => app.instance.assets.collect(gcTime), 1);
  try {
    await pending;
  } finally {
    clearInterval(collector);
  }
  expect(app.instance.assets.collect(gcTime)).toBe(1);
  expect((await app.get(`/api/assets/${orphanHash}`)).status).toBe(404);

  const inspect = new Database(join(directory, databaseName), { readonly: true });
  try {
    expect(
      JSON.stringify(
        inspect
          .query(
            "SELECT payload FROM board_elements UNION ALL SELECT payload FROM board_snapshots UNION ALL SELECT response FROM board_commands",
          )
          .all(),
      ),
    ).not.toContain(";base64,");
    expect(inspect.query('SELECT id FROM board_elements WHERE id = "big"').get()).toBeNull();
  } finally {
    inspect.close();
  }

  const destination = join(directory, "restored");
  await restoreBackup(backup, destination);
  const restoredApp = launch(destination);
  expect(await restoredApp.snapshot()).toEqual(recovered);
  expect(await (await restoredApp.get(`/api/assets/${sha256}`)).text()).toBe(svg);
  expect(await (await restoredApp.get(`/api/assets/${orphanHash}`)).text()).toContain('width="13"');
  const bytes = await readFile(join(backup, "assets", sha256));
  bytes[bytes.length - 1] = 0;
  await writeFile(join(backup, "assets", sha256), bytes);
  await expect(restoreBackup(backup, join(directory, "corrupt"))).rejects.toThrow("hash");

  one.ws.close();
  reconnect.ws.close();
  await app.shutdown();
  const restarted = launch(directory);
  expect(await restarted.snapshot()).toEqual(recovered);
  expect(await (await restarted.get(`/api/assets/${sha256}`)).text()).toBe(svg);
}, 30_000);

test("an open WebSocket closes when its authenticated session expires", async () => {
  const app = launch(await fixture());
  const expiry = String(Math.ceil(Date.now() / 1000) + 1);
  const mac = new Bun.CryptoHasher("sha256", "integration-token")
    .update(`whiteboard-browser-session:${expiry}`)
    .digest("hex");
  const { ws } = await connect(app.base, 0, `whiteboard_session=${expiry}.${mac}`);
  const closed = new Promise<CloseEvent>((resolve) =>
    ws.addEventListener("close", resolve, { once: true }),
  );
  expect(ws.readyState).toBe(WebSocket.OPEN);
  expect(await closed).toMatchObject({ code: 4401, reason: "Session expired" });
});

test("parallel Raw agent updates cannot advance an existing element with only a lower nonce", async () => {
  const app = launch(await fixture());
  const route = `${app.path}/batches`;
  const rect = {
    ...geometry,
    id: "rect",
    type: "rectangle",
    version: 1,
    versionNonce: 3,
    isDeleted: false,
  };
  expect(
    (
      await app.post(route, {
        idempotencyKey: "create",
        baseRevision: 0,
        operations: [{ type: "raw", id: rect.id, element: rect }],
      })
    ).status,
  ).toBe(200);
  const responses = await Promise.all([
    app.post(route, {
      idempotencyKey: "raw-one",
      operations: [
        { type: "raw", id: rect.id, expectedVersion: 1, element: { ...rect, versionNonce: 2 } },
      ],
    }),
    app.post(route, {
      idempotencyKey: "raw-two",
      operations: [
        { type: "raw", id: rect.id, expectedVersion: 1, element: { ...rect, versionNonce: 1 } },
      ],
    }),
  ]);
  expect(responses.map(({ status }) => status)).toEqual([409, 409]);
  expect(await app.snapshot()).toMatchObject({ revision: 1, elements: [rect] });
});

test("agent mutations enforce per-element versions and keep the latest 20 restore points", async () => {
  const app = launch(await fixture());
  const route = `${app.path}/batches`;
  let target: Element | undefined;
  for (let revision = 0; revision < 23; revision++) {
    const response = await app.post(route, {
      idempotencyKey: `agent-${revision}`,
      ...(revision === 0
        ? { operations: [{ id: "target", type: "box", expectedVersion: 0 }] }
        : {
            operations: [
              {
                type: "raw",
                id: "target",
                expectedVersion: revision,
                element: { ...target, x: revision, version: revision + 1 },
              },
            ],
          }),
    });
    expect(response.status).toBe(200);
    target = ack.parse(await response.json()).canonicalElements[0];
  }
  const snapshots = (await (await app.get(`${app.path}/snapshots`)).json()) as {
    revision: number;
  }[];
  expect(snapshots.map(({ revision }) => revision)).toEqual(
    Array.from({ length: 20 }, (_, i) => 22 - i),
  );
  const command = {
    idempotencyKey: "wrong-version",
    operations: [
      { type: "delete", id: "target", expectedVersion: 1 },
      { type: "box", id: "uncommitted", expectedVersion: 0 },
    ],
  };
  const failed = await app.post(route, command);
  expect(failed.status).toBe(409);
  expect(await failed.json()).toMatchObject({
    currentRevision: 23,
    currentElements: [{ id: "target", version: 23 }],
  });
  const invalid = await app.post(route, {
    idempotencyKey: "bad-binding",
    baseRevision: 23,
    operations: [{ type: "arrow", id: "arrow", startId: "uncommitted" }],
  });
  expect(invalid.status).toBe(400);
  const scene = await app.snapshot();
  expect(scene.elements.map(({ id }) => id)).toEqual(["target"]);
  expect(scene.revision).toBe(23);
  expect(await (await app.get(`${app.path}/snapshots`)).json()).toEqual(snapshots);
});

test("unauthenticated local writes check browser Origin and Fetch Metadata as well as JSON media type", async () => {
  const { base } = launch(await fixture(), {
    AUTH_MODE: "none",
    ALLOWED_HOSTS: "WHITEBOARD.TEST",
  });
  const req = (route: string, extra: Record<string, string>, body: string) =>
    fetch(base + route, {
      method: "POST",
      headers: { Host: "WhiteBoard.Test", ...extra },
      body,
    });
  const json = '{"name":"Local board"}';
  const contentType = { "Content-Type": "application/json; charset=utf-8" };
  const unsafeHeaders: Record<string, string>[] = [
    { Origin: "https://example.test" },
    { "Sec-Fetch-Site": "cross-site" },
  ];
  for (const unsafe of unsafeHeaders) {
    expect((await req("/api/boards", { ...contentType, ...unsafe }, json)).status).toBe(403);
    expect((await req("/api/assets", { ...unsafe }, svg)).status).toBe(403);
  }
  expect((await req("/api/boards", {}, json)).status).toBe(400);
  expect(
    (await req("/api/boards", { ...contentType, Origin: "http://whiteboard.test" }, json)).status,
  ).toBe(201);
  expect((await req("/api/assets", {}, svg)).status).toBe(201);
});

test("SVG upload rejects multiple root closing tags while accepting a single root", async () => {
  const { base } = launch(await fixture());
  const upload = (body: string) =>
    fetch(`${base}/api/assets`, { method: "POST", headers: token, body });
  expect((await upload(`${svg}</svg>`)).status).toBe(400);
  expect((await upload(`${svg}${svg}`)).status).toBe(400);
  expect((await upload(`${svg}<!-- trailing -->`)).status).toBe(400);
  expect((await upload(svg.replace("</svg>", "<g></svg></g>"))).status).toBe(400);
  expect((await upload(svg)).status).toBe(201);
});

test("nested SVG elements do not end the root element", () => {
  const nested = Buffer.from(
    '<svg width="12" height="8"><g><svg viewBox="0 0 2 3"><!-- </svg> --><svg/></svg></g></svg>',
  );
  expect(sniffImage(nested, nested.length)).toEqual({
    mime: "image/svg+xml",
    width: 12,
    height: 8,
  });
});

test("Content-Length must be an unsigned decimal safe integer", () => {
  const request = (length: string) =>
    new Request("http://localhost", { headers: { "Content-Length": length } });
  for (const length of ["", "-1", "+1", "1.5", "1e2", "0x10", "0, 0", "9007199254740992"]) {
    expect(() => contentLength(request(length))).toThrow("Invalid Content-Length");
  }
  expect(contentLength(request("00012"))).toBe(12);
  expect(contentLength(request(String(Number.MAX_SAFE_INTEGER)))).toBe(Number.MAX_SAFE_INTEGER);
});

test("DSL deletes reject version exhaustion without writing a tombstone", async () => {
  const app = launch(await fixture());
  const route = `${app.path}/batches`;
  const create = await app.post(route, {
    idempotencyKey: "near-max",
    baseRevision: 0,
    operations: ["last-delete", "exhausted"].map((id, i) => ({
      type: "raw",
      id,
      element: {
        ...geometry,
        id,
        type: "rectangle",
        isDeleted: false,
        version: Number.MAX_SAFE_INTEGER - 2 + i,
        versionNonce: 0,
      },
    })),
  });
  expect(create.status).toBe(200);
  const remove = (id: string, baseRevision: number) =>
    app.post(route, {
      idempotencyKey: id,
      baseRevision,
      operations: [{ type: "delete", id }],
    });
  expect((await remove("last-delete", 1)).status).toBe(200);
  const before = await app.snapshot();
  expect(before.tombstones).toMatchObject([
    { id: "last-delete", version: Number.MAX_SAFE_INTEGER - 1 },
  ]);
  expect((await remove("exhausted", 2)).status).toBe(409);
  expect(await app.snapshot()).toEqual(before);
});

test("invalid DSL output and shape updates leave the scene, snapshots and command receipts unchanged", async () => {
  const app = launch(await fixture());
  const route = `${app.path}/batches`;
  const command = (idempotencyKey: string, operations: unknown[], baseRevision = 0) =>
    app.post(route, { idempotencyKey, operations, baseRevision });
  expect(
    (await command("box", [{ type: "box", id: "box", x: 25, text: "data:image/png;base64,abc" }]))
      .status,
  ).toBe(400);
  expect(await app.snapshot()).toMatchObject({ revision: 0, elements: [] });
  expect(await (await app.get(`${app.path}/snapshots`)).json()).toEqual([]);
  expect((await command("box", [{ type: "box", id: "box", x: 25 }])).status).toBe(200);
  const scene = await app.snapshot();
  const snapshots = await (await app.get(`${app.path}/snapshots`)).json();
  for (const type of ["box", "text", "arrow", "frame", "image"]) {
    expect(
      (
        await command(
          `replace-${type}`,
          [{ type, id: "box", text: "replacement", fileId: "a".repeat(64) }],
          1,
        )
      ).status,
    ).toBe(409);
  }
  expect(await app.snapshot()).toEqual(scene);
  expect(await (await app.get(`${app.path}/snapshots`)).json()).toEqual(snapshots);
});

test("raw mutations require renderer fields through both REST writers and WebSocket", async () => {
  const app = launch(await fixture());
  const ws = await connect(app.base, 0, await browserIdentity(app.base));
  for (const type of ["line", "arrow", "freedraw", "text", "image"]) {
    const raw = {
      ...geometry,
      id: type,
      version: 1,
      versionNonce: 0,
      isDeleted: false as const,
      type,
    };
    const envelope = { batchId: type, senderClientId: "test", baseRevision: 0 };
    expect((await app.post(`${app.path}/sync`, { ...envelope, elements: [raw] })).status).toBe(400);
    expect(
      (
        await app.post(`${app.path}/batches`, {
          idempotencyKey: type,
          baseRevision: 0,
          operations: [{ type: "raw", id: type, element: raw }],
        })
      ).status,
    ).toBe(400);
    ws.ws.send(JSON.stringify({ ...envelope, elements: [raw] }));
    expect(await ws.next("error")).toMatchObject({ status: 400 });
  }
  expect(await app.snapshot()).toMatchObject({ revision: 0, elements: [] });
});

test("agent batches reject duplicate final labels in either ID order without writing", async () => {
  for (const [first, second] of [
    ["aaa", "zzz"],
    ["zzz", "aaa"],
  ]) {
    const app = launch(await fixture());
    const route = `${app.path}/batches`;
    expect(
      (
        await app.post(route, {
          idempotencyKey: "initial",
          baseRevision: 0,
          operations: [{ type: "box", id: "box", text: "original", textId: first }],
        })
      ).status,
    ).toBe(200);
    const before = await app.snapshot();
    const snapshots = await (await app.get(`${app.path}/snapshots`)).json();
    expect(
      (
        await app.post(route, {
          idempotencyKey: "duplicate",
          baseRevision: 1,
          operations: [{ type: "text", id: second, text: "new", containerId: "box" }],
        })
      ).status,
    ).toBe(400);
    expect(await app.snapshot()).toEqual(before);
    expect(await (await app.get(`${app.path}/snapshots`)).json()).toEqual(snapshots);
  }
});

test("agent rejects invalid arrow targets and browser repair clears the same bindings", async () => {
  const app = launch(await fixture());
  const agent = (body: unknown) => app.post(`${app.path}/batches`, body);
  expect(
    (
      await agent({
        idempotencyKey: "setup",
        baseRevision: 0,
        operations: [{ type: "box", id: "box", text: "bound", textId: "label" }],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await agent({
        idempotencyKey: "bad-target",
        baseRevision: 1,
        operations: [{ type: "arrow", id: "arrow", startId: "label" }],
      })
    ).status,
  ).toBe(400);
  const response = await app.post(`${app.path}/sync`, {
    batchId: "repaired",
    senderClientId: "test",
    baseRevision: 1,
    elements: [
      {
        ...geometry,
        id: "arrow",
        type: "arrow",
        version: 1,
        versionNonce: 0,
        isDeleted: false,
        points: [
          [0, 0],
          [1, 1],
        ],
        startBinding: { elementId: "label" },
      },
    ],
  });
  expect(response.status).toBe(200);
  expect(ack.parse(await response.json()).canonicalElements).toMatchObject([
    { id: "arrow", startBinding: null, version: 2 },
  ]);
});

test("image restore requires seeing the delete and removes only tombstone asset links", async () => {
  const directory = await fixture();
  const app = launch(directory);
  const upload = await fetch(`${app.base}/api/assets`, {
    method: "POST",
    headers: token,
    body: svg,
  });
  const { sha256 } = (await upload.json()) as { sha256: string };
  expect(
    (
      await app.post(`${app.path}/batches`, {
        idempotencyKey: "image",
        baseRevision: 0,
        operations: [{ type: "image", id: "image", fileId: sha256 }],
      })
    ).status,
  ).toBe(200);
  const [image] = (await app.snapshot()).elements;
  if (!image) throw new Error("Missing test image");
  const ws = await connect(app.base, 1, await browserIdentity(app.base));
  ws.send("delete", 1, [{ id: "image", version: 2, versionNonce: 15, isDeleted: true }]);
  expect(await ws.next("ack")).toMatchObject({
    revision: 2,
    canonicalElements: [{ deletedRevision: 2 }],
  });
  const links = () => {
    using db = new Database(join(directory, databaseName), { readonly: true });
    return db.query("SELECT kind, sha256 FROM board_assets WHERE owner_id='image'").all();
  };
  expect(links()).toEqual([{ kind: "tombstone", sha256 }]);
  ws.send("concurrent", 2, [{ ...image, version: 2, versionNonce: 1 }]);
  expect(await ws.next("ack")).toMatchObject({ revision: 2, accepted: [], replayed: true });
  ws.send("offline", 1, [{ ...image, version: 10 }]);
  expect(await ws.next("ack")).toMatchObject({ revision: 2, accepted: [], replayed: true });
  expect(links()).toEqual([{ kind: "tombstone", sha256 }]);
  ws.send("undo", 2, [{ ...image, version: 3 }]);
  expect(await ws.next("ack")).toMatchObject({ revision: 3, accepted: ["image"] });
  expect(links()).toEqual([{ kind: "element", sha256 }]);
  ws.send("delete", 1, [{ id: "image", version: 2, versionNonce: 15, isDeleted: true }]);
  expect(await ws.next("ack")).toMatchObject({ revision: 3, replayed: true });
});

test("the tombstone migration conservatively uses the current revision for legacy deletes", async () => {
  const directory = await fixture();
  const app = launch(directory);
  expect(
    (
      await app.post(`${app.path}/batches`, {
        idempotencyKey: "create",
        baseRevision: 0,
        operations: [{ type: "box", id: "shape" }],
      })
    ).status,
  ).toBe(200);
  const old = (await app.snapshot()).elements[0];
  if (!old) throw new Error("Missing test shape");
  expect(
    (
      await app.post(`${app.path}/batches`, {
        idempotencyKey: "delete",
        baseRevision: 1,
        operations: [
          { type: "delete", id: old.id },
          { type: "box", id: "kept" },
        ],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await app.post(`${app.path}/batches`, {
        idempotencyKey: "create-later",
        baseRevision: 2,
        operations: [{ type: "box", id: "later" }],
      })
    ).status,
  ).toBe(200);
  await app.shutdown();
  {
    using db = new Database(join(directory, databaseName));
    db.exec("ALTER TABLE board_tombstones DROP COLUMN deleted_revision");
    db.run("DELETE FROM schema_migrations WHERE version = 2");
  }
  const upgraded = launch(directory);
  expect((await upgraded.snapshot()).tombstones).toMatchObject([
    { id: old.id, deletedRevision: 3 },
  ]);
  const result = await upgraded.post(`${upgraded.path}/sync`, {
    batchId: "stale",
    senderClientId: "legacy",
    baseRevision: 2,
    elements: [{ ...old, version: 3 }],
  });
  expect(ack.parse(await result.json())).toMatchObject({ accepted: [], replayed: true });
});

test("agent raw restore against a tombstone requires a strictly higher version and SVG ignores quoted attributes", async () => {
  const directory = await fixture();
  const app = launch(directory);
  expect(
    (
      await app.post(`${app.path}/batches`, {
        idempotencyKey: "create-tomb",
        baseRevision: 0,
        operations: [{ type: "box", id: "target" }],
      })
    ).status,
  ).toBe(200);
  const [created] = (await app.snapshot()).elements;
  if (!created) throw new Error("Missing target");
  expect(
    (
      await app.post(`${app.path}/batches`, {
        idempotencyKey: "del-tomb",
        baseRevision: 1,
        operations: [
          {
            type: "raw",
            id: "target",
            expectedVersion: 1,
            element: { id: "target", version: 2, versionNonce: 50, isDeleted: true },
          },
        ],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await app.post(`${app.path}/batches`, {
        idempotencyKey: "stale-restore-op",
        baseRevision: 2,
        operations: [
          {
            type: "raw",
            id: "target",
            expectedVersion: 2,
            element: { ...created, version: 2, versionNonce: 10, isDeleted: false },
          },
        ],
      })
    ).status,
  ).toBe(409);
  const spoofedSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" data-note="width=10 height=10" width="9000" height="9000"></svg>';
  expect(
    (
      await fetch(`${app.base}/api/assets`, {
        method: "POST",
        headers: token,
        body: spoofedSvg,
      })
    ).status,
  ).toBe(413);
});

test("projects and boards support hierarchy, search, archive and transactional deletion", async () => {
  const directory = await fixture();
  const app = launch(directory);
  const projects = "/api/projects";
  const boards = "/api/boards";
  const createProject = async (slug: string, parentId?: string) =>
    project.parse(await (await app.post(projects, { name: slug, slug, parentId })).json());
  const parent = await createProject("studio");
  const child = await createProject("studio", parent.id);
  const elsewhere = await createProject("elsewhere");
  const peer = await createProject("studio", elsewhere.id);
  expect((await app.post(projects, { name: "Duplicate", slug: "studio" })).status).toBe(409);
  expect((await app.patch(`${projects}/${parent.id}`, { parentId: child.id })).status).toBe(409);
  expect((await app.patch(`${projects}/${child.id}`, { parentId: child.id })).status).toBe(409);
  expect((await app.patch(`${projects}/${peer.id}`, { parentId: parent.id })).status).toBe(409);
  expect(
    project.parse(
      await (
        await app.patch(`${projects}/${child.id}`, {
          name: "Child",
          description: "Nested notes",
        })
      ).json(),
    ),
  ).toMatchObject({ name: "Child", description: "Nested notes", parentId: parent.id });
  expect(await (await app.get(projects)).json()).toContainEqual(
    expect.objectContaining({ id: parent.id, parentId: null }),
  );

  expect((await app.post(boards, { name: "Missing project", projectId: "unknown" })).status).toBe(
    404,
  );
  expect(
    (await app.post(boards, { name: "Unknown target", feedbackTargetId: "unknown" })).status,
  ).toBe(400);
  const board = boardMetadata.parse(
    await (
      await app.post(boards, {
        name: "Roadmap",
        slug: "plan",
        description: "Überblick, 100%",
        projectId: parent.id,
      })
    ).json(),
  );
  const path = `${boards}/${board.id}`;
  expect((await app.post(boards, { name: "Duplicate", slug: "plan" })).status).toBe(409);
  expect(scene.parse(await (await app.get(path)).json())).toMatchObject(board);
  for (const q of ["road", "plan", "ÜBER", "100%"]) {
    expect(
      await (await app.get(`${boards}?projectId=${parent.id}&q=${encodeURIComponent(q)}`)).json(),
    ).toEqual([board]);
  }
  expect(await (await app.get(`${boards}?projectId=${elsewhere.id}`)).json()).toEqual([]);
  await Bun.sleep(5);
  const archived = boardMetadata.parse(
    await (await app.patch(path, { name: "Updated", archived: true })).json(),
  );
  expect(archived.archivedAt).toEqual(expect.any(Number));
  expect(archived.updatedAt).toBeGreaterThan(board.updatedAt);
  expect(await (await app.get(`${boards}?q=updated`)).json()).toEqual([]);
  expect((await (await app.get(`${boards}?includeArchived=true`)).json())[0]).toEqual(archived);
  expect((await app.get(`${boards}?includeArchived=yes`)).status).toBe(400);
  expect(scene.parse(await (await app.get(path)).json())).toMatchObject(archived);
  expect((await app.patch(path, { archived: false })).status).toBe(200);

  expect((await app.remove(`${projects}/${elsewhere.id}?force=true`)).status).toBe(409);
  expect((await app.remove(`${projects}/${parent.id}`)).status).toBe(409);
  expect((await app.remove(`${projects}/${parent.id}?force=false`)).status).toBe(409);
  expect((await app.remove(`${projects}/${parent.id}?force=true`)).status).toBe(204);
  expect(scene.parse(await (await app.get(path)).json()).projectId).toBe("default");
  expect(await (await app.get(projects)).json()).toContainEqual(
    expect.objectContaining({ id: child.id, parentId: null }),
  );
  expect((await app.remove(`${projects}/${child.id}`)).status).toBe(204);
  expect((await app.remove(`${projects}/default?force=true`)).status).toBe(409);
  expect((await app.remove(app.path)).status).toBe(409);

  const upload = await fetch(`${app.base}/api/assets`, {
    method: "POST",
    headers: token,
    body: svg,
  });
  const image = (await upload.json()).sha256;
  expect(
    (
      await app.post(`${path}/batches`, {
        idempotencyKey: "create",
        baseRevision: 0,
        operations: [
          { type: "image", id: "image", fileId: image },
          { type: "box", id: "keep" },
        ],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await app.post(`${path}/batches`, {
        idempotencyKey: "delete",
        baseRevision: 1,
        operations: [{ type: "delete", id: "image" }],
      })
    ).status,
  ).toBe(200);
  expect((await app.post(`${path}/comments`, { body: "Board notes" })).status).toBe(201);
  using db = new Database(join(directory, databaseName), { readonly: true });
  const tables = [
    "board_elements",
    "board_tombstones",
    "board_snapshots",
    "board_assets",
    "board_commands",
    "board_layers",
    "board_comments",
  ];
  for (const table of tables)
    expect(db.query(`SELECT 1 FROM ${table} WHERE board_id = ?`).get(board.id)).not.toBeNull();
  expect((await app.remove(path)).status).toBe(204);
  expect((await app.get(path)).status).toBe(404);
  for (const table of tables)
    expect(db.query(`SELECT 1 FROM ${table} WHERE board_id = ?`).get(board.id)).toBeNull();
  expect((await app.get(`/api/assets/${image}`)).status).toBe(200);
  expect((await app.snapshot()).id).toBe("default");
});

test("comment CRUD and thread resolution broadcast canonical events to all peers", async () => {
  const app = launch(await fixture());
  const cookie = await browserIdentity(app.base);
  const peers = [await connect(app.base, 0, cookie), await connect(app.base, 0, cookie)];
  const comments = `${app.path}/comments`;
  expect(
    (await app.post(comments, { body: "bad", anchor: { type: "element", elementId: "missing" } }))
      .status,
  ).toBe(400);
  expect((await app.post(comments, { body: "bad", threadId: "missing" })).status).toBe(404);
  expect(
    (await app.post(comments, { body: "bad", anchor: { type: "point", x: 0, y: null } })).status,
  ).toBe(400);
  const anchor = { type: "point", x: 5.5, y: -7.5 };
  const root = boardComment.parse(
    await (await app.post(comments, { author: "Reviewer", body: "Review this", anchor })).json(),
  );
  expect(root).toMatchObject({ anchor, author: "Reviewer", resolved: false, threadId: root.id });
  expect((await app.post(comments, { body: "bad", threadId: root.id, anchor })).status).toBe(400);
  const reply = boardComment.parse(
    await (await app.post(comments, { body: "Reply", threadId: root.id })).json(),
  );
  expect(reply).toMatchObject({ anchor, threadId: root.id });
  for (const peer of peers) {
    for (const comment of [root, reply]) {
      expect(await peer.next("comment:created")).toMatchObject({ boardId: "default", comment });
    }
  }

  const commentPath = `${comments}/${reply.id}`;
  const resolved = boardComment.parse(
    await (await app.patch(commentPath, { body: "Edited", resolved: true })).json(),
  );
  expect(resolved).toMatchObject({ body: "Edited", resolved: true });
  for (const peer of peers) {
    const updates = [await peer.next("comment:updated"), await peer.next("comment:updated")];
    expect(updates).toContainEqual(expect.objectContaining({ comment: resolved }));
    expect(updates).toContainEqual(
      expect.objectContaining({
        comment: expect.objectContaining({ id: root.id, resolved: true, body: root.body }),
      }),
    );
  }
  expect(await (await app.get(`${comments}?resolved=false`)).json()).toEqual([]);
  expect(await (await app.get(`${comments}?resolved=true`)).json()).toHaveLength(2);
  expect((await app.remove(`${comments}/${root.id}`)).status).toBe(204);
  for (const peer of peers) {
    expect(await peer.next("comment:deleted")).toMatchObject({
      boardId: "default",
      comment: { id: root.id, threadId: root.id, resolved: true },
    });
  }
  expect(await (await app.get(comments)).json()).toEqual([resolved]);
  const later = boardComment.parse(
    await (await app.post(comments, { body: "After deleting the root", threadId: root.id })).json(),
  );
  expect(later).toMatchObject({ anchor, threadId: root.id, resolved: true });
  expect((await app.remove(`${comments}/missing`)).status).toBe(404);
  expect((await app.snapshot()).revision).toBe(0);
});

for (const writer of ["browser", "agent", "restore"] as const) {
  test(`${writer} deletion atomically orphans comments using the last element coordinates`, async () => {
    const app = launch(await fixture());
    await app.post(`${app.path}/batches`, {
      idempotencyKey: "create",
      baseRevision: 0,
      operations: [{ type: "box", id: "shape", x: 9, y: 11 }],
    });
    const [restorePoint] = await (await app.get(`${app.path}/snapshots`)).json();
    const [shape] = (await app.snapshot()).elements;
    if (!shape) throw new Error("Missing test shape");
    const comments = `${app.path}/comments`;
    const peer = await connect(app.base, 1, await browserIdentity(app.base));
    const comment = boardComment.parse(
      await (
        await app.post(comments, {
          body: "Anchored",
          anchorType: "element",
          anchorElementId: shape.id,
        })
      ).json(),
    );
    expect(comment.anchor).toEqual({ type: "element", elementId: shape.id, x: 9, y: 11 });
    await peer.next("comment:created");
    const reply = boardComment.parse(
      await (await app.post(comments, { body: "Reply", threadId: comment.threadId })).json(),
    );
    await peer.next("comment:created");
    expect((await app.patch(`${comments}/${reply.id}`, { resolved: true })).status).toBe(200);
    await peer.next("comment:updated");
    await peer.next("comment:updated");
    peer.send("move", 1, [{ ...shape, x: 77, y: -88, version: 2 }]);
    await peer.next("ack");
    if (writer === "browser") {
      peer.send("delete", 2, [{ id: shape.id, version: 3, versionNonce: 0, isDeleted: true }]);
      await peer.next("ack");
    } else {
      const result =
        writer === "agent"
          ? await app.post(`${app.path}/batches`, {
              idempotencyKey: "delete",
              baseRevision: 2,
              operations: [{ type: "delete", id: shape.id }],
            })
          : await app.post(`${app.path}/snapshots/${restorePoint.id}/restore`, {
              idempotencyKey: "restore",
              expectedRevision: 2,
            });
      expect(result.status).toBe(200);
      await peer.next("delta");
    }
    const ids = new Set([comment.id, reply.id]);
    for (let count = 0; count < 2; count++) {
      const event = await peer.next("comment:updated");
      if (event.type !== "comment:updated") throw new Error("Missing orphan event");
      expect(ids.delete(event.comment.id)).toBe(true);
      expect(event.comment).toMatchObject({
        anchor: { type: "element", elementId: shape.id, x: 77, y: -88 },
        orphaned: true,
        resolved: true,
      });
    }
    expect((await app.snapshot()).elements).toEqual([]);
    const stored = await (await app.get(comments)).json();
    expect(stored).toHaveLength(2);
    expect(stored.every((row: { orphaned: boolean }) => row.orphaned)).toBe(true);
    const later = boardComment.parse(
      await (await app.post(comments, { body: "Still anchored", threadId: comment.id })).json(),
    );
    expect(later).toMatchObject({
      anchor: { type: "element", x: 77, y: -88 },
      orphaned: true,
      resolved: true,
    });
    await peer.next("comment:created");
    peer.send("undo-delete", 3, [{ ...shape, x: 77, y: -88, version: 4 }]);
    await peer.next("ack");
    const restoredIds = new Set([comment.id, reply.id, later.id]);
    for (let count = 0; count < 3; count++) {
      const event = await peer.next("comment:updated");
      if (event.type !== "comment:updated") throw new Error("Missing restored anchor event");
      expect(restoredIds.delete(event.comment.id)).toBe(true);
      expect(event.comment).toMatchObject({ orphaned: false, resolved: true });
    }
    const restored = boardComment.array().parse(await (await app.get(comments)).json());
    expect(restored).toHaveLength(3);
    expect(restored.every(({ orphaned }) => !orphaned)).toBe(true);
  });
}

const feedbackPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0XQAAAAASUVORK5CYII=",
  "base64",
);
const hookKey = "fixture-signing-value";
const sign = (value: string) => createHmac("sha256", hookKey).update(value).digest("hex");

function receiver(handler: (req: Request) => Promise<Response> | Response) {
  const instance = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  stop.push(() => instance.stop(true));
  return instance.url.origin;
}

test("feedback dispatches multipart and JSON using retained PNGs and exact signed envelope bytes", async () => {
  const directory = await fixture();
  const captures: { media: string | null; headers: Headers; wire: string; png?: ArrayBuffer }[] =
    [];
  const hook = receiver(async (req) => {
    const media = req.headers.get("content-type");
    if (media === "application/json") {
      captures.push({ media, headers: req.headers, wire: await req.text() });
    } else {
      const parts = await req.formData();
      const png = parts.get("screenshot");
      captures.push({
        media,
        headers: req.headers,
        wire: String(parts.get("envelope")),
        png: png instanceof File ? await png.arrayBuffer() : undefined,
      });
    }
    return new Response(null, { status: 204 });
  });
  const app = launch(directory, {
    PUBLIC_BASE_URL: "https://canvas.example/whiteboard",
    FEEDBACK_TARGETS_JSON: JSON.stringify([
      { id: "multipart", name: "Images", url: hook, secret: hookKey },
      {
        id: "json",
        url: hook,
        format: "json",
        secret: hookKey,
        signatureHeader: "X-Hook",
        signaturePrefix: "v1=",
      },
    ]),
  });
  expect(await (await app.get("/api/feedback-targets")).json()).toEqual([
    { id: "multipart", name: "Images", format: "multipart" },
    { id: "json", name: "json", format: "json" },
  ]);
  const route = `${app.path}/feedback`;
  expect((await app.post(route, { targetId: "unknown" })).status).toBe(400);
  expect((await app.post(route, { url: hook, targetId: "json" })).status).toBe(400);
  expect((await app.post(route, {})).status).toBe(400);
  expect(
    (await app.patch(app.path, { name: "Review plan", feedbackTargetId: "multipart" })).status,
  ).toBe(200);
  expect(
    (
      await app.post(`${app.path}/batches`, {
        idempotencyKey: "diagram",
        baseRevision: 0,
        operations: [
          { type: "box", id: "from", text: "Départ", origin: "deliv-1" },
          { type: "box", id: "to", text: "Ziel", x: 400 },
          {
            type: "arrow",
            id: "connector",
            origin: "deliv-1",
            startId: "from",
            endId: "to",
            points: [
              [0, 0],
              [300, 5],
            ],
          },
        ],
      })
    ).status,
  ).toBe(200);
  const c = boardComment.parse(
    await (
      await app.post(`${app.path}/comments`, {
        body: "Ship?",
        anchor: { type: "element", elementId: "from" },
      })
    ).json(),
  );
  await app.patch(`${app.path}/comments/${c.id}`, { resolved: true });

  const multipart = new FormData();
  multipart.set(
    "payload",
    JSON.stringify({
      note: "A \n B",
      selectedIds: ["from", "from"],
      screenshotScope: "board",
    }),
  );
  multipart.set("screenshot", new Blob([feedbackPng], { type: "image/png" }), "screen.png");
  const postMultipart = (body: FormData) =>
    fetch(app.base + route, { headers: token, method: "POST", body });
  const sent = await postMultipart(multipart);
  expect(sent.status).toBe(200);
  const receipt = feedbackDelivery.parse(await sent.json());
  const pngSha256 = new Bun.CryptoHasher("sha256").update(feedbackPng).digest("hex");
  expect(receipt).toMatchObject({
    status: "delivered",
    targetId: "multipart",
    httpStatus: 204,
    pngSha256,
    attempts: 1,
  });

  const json = await app.post(route, {
    targetId: "json",
    pngSha256,
    note: "A \n B",
    selectedIds: ["from", "to", "missing"],
    screenshotScope: "selection",
    pixelWidth: 800,
    pixelHeight: 125,
    padding: 10,
  });
  expect(json.status).toBe(200);
  const second = feedbackDelivery.parse(await json.json());
  expect(captures).toHaveLength(2);
  expect(captures[0]?.media).toStartWith("multipart/form-data;");
  expect(Buffer.from(captures[0]?.png ?? new ArrayBuffer(0))).toEqual(feedbackPng);
  expect(captures[1]?.media).toBe("application/json");
  using db = new Database(join(directory, databaseName), { readonly: true });
  for (const [result, record] of [
    [receipt, captures[0]],
    [second, captures[1]],
  ] as const) {
    if (!record) throw new Error("Missing HTTP capture");
    const envelope = feedbackEnvelope.parse(JSON.parse(record.wire));
    expect(envelope).toMatchObject({
      deliveryId: result.deliveryId,
      boardRevision: 1,
      boardName: "Review plan",
      boardUrl: "https://canvas.example/whiteboard/boards/default",
      pngSha256,
      screenshotUrl: `https://canvas.example/whiteboard/api/assets/${pngSha256}`,
      note: "A \n B",
      selectedIds: result === receipt ? ["from"] : ["from", "to", "missing"],
      screenshotScope: result === receipt ? "board" : "selection",
      arrows: [
        {
          id: "connector",
          origin: "deliv-1",
          from: { elementId: "from", text: "Départ" },
          to: { elementId: "to", text: "Ziel" },
        },
      ],
      comments: [{ threadId: c.id, resolved: true, orphaned: false, anchor: c.anchor }],
    });
    expect(envelope.selectionBounds).toEqual(
      result === receipt
        ? { x: 0, y: 0, width: 160, height: 88 }
        : { x: 0, y: 0, width: 560, height: 88, pixelWidth: 800, pixelHeight: 125, padding: 10 },
    );
    expect(envelope.items).toContainEqual(
      expect.objectContaining({ id: "from", text: "Départ", origin: "deliv-1" }),
    );
    expect(record.headers.get("X-Whiteboard-Delivery-Id")).toBe(result.deliveryId);
    const timestamp = record.headers.get("X-Whiteboard-Timestamp");
    expect(timestamp).toMatch(/^\d+$/);
    expect(record.headers.get("X-Whiteboard-Signature")).toBe(
      `sha256=${sign(`${timestamp}.${record.wire}`)}`,
    );
    expect(
      db.query("SELECT envelope_json FROM feedback_deliveries WHERE id = ?").get(result.deliveryId),
    ).toEqual({ envelope_json: record.wire });
  }
  expect(captures[1]?.headers.get("X-Hook")).toBe(`v1=${sign(captures[1]?.wire ?? "")}`);
  const history = await (await app.get(route)).json();
  expect(history).toEqual([second, receipt]);
  expect(JSON.stringify(history)).not.toContain(hook);
  expect(app.instance.assets.collect(Date.now() + 2 * 60 * 60 * 1000)).toBe(0);
  expect(Buffer.from(await (await app.get(`/api/assets/${pngSha256}`)).arrayBuffer())).toEqual(
    feedbackPng,
  );

  multipart.set("screenshot", new Blob([svg], { type: "image/png" }), "wrong.png");
  expect((await postMultipart(multipart)).status).toBe(400);
  multipart.set(
    "screenshot",
    new Blob([feedbackPng, new Uint8Array(FEEDBACK_PNG_LIMIT)]),
    "large.png",
  );
  expect((await postMultipart(multipart)).status).toBe(413);
  expect(captures).toHaveLength(2);
});

test("feedback rejects contradictory screenshot inputs before dispatch", async () => {
  let sends = 0;
  const hook = receiver(() => {
    sends++;
    return new Response(null, { status: 204 });
  });
  const app = launch(await fixture(), {
    FEEDBACK_TARGETS_JSON: JSON.stringify([{ id: "hook", url: hook }]),
  });
  const route = `${app.path}/feedback`;
  const sha256 = new Bun.CryptoHasher("sha256").update(feedbackPng).digest("hex");
  for (const input of [
    { screenshotScope: "none", pngSha256: sha256 },
    { screenshotScope: "selection", selectedIds: [] },
    { screenshotScope: "board", pixelWidth: 1 },
    { pixelHeight: 1 },
    { screenshotScope: "none", padding: 0 },
  ]) {
    expect((await app.post(route, { targetId: "hook", ...input })).status).toBe(400);
  }
  const multipart = new FormData();
  multipart.set("payload", JSON.stringify({ targetId: "hook", screenshotScope: "none" }));
  multipart.set("screenshot", new Blob([feedbackPng], { type: "image/png" }), "screen.png");
  const response = await fetch(app.base + route, {
    headers: token,
    method: "POST",
    body: multipart,
  });
  expect(response.status).toBe(400);
  expect(await (await app.get(route)).json()).toEqual([]);
  expect(sends).toBe(0);
});

test("feedback stores pending before sending, refuses redirects, retries unchanged and pins screenshots until deletion", async () => {
  const directory = await fixture();
  const attempts: {
    wire: string;
    timestamp: string | null;
    signature: string | null;
    pending: unknown;
  }[] = [];
  let redirected = 0;
  const retryReceived = Promise.withResolvers<void>();
  const finishRetry = Promise.withResolvers<void>();
  const hook = receiver(async (req) => {
    if (new URL(req.url).pathname === "/elsewhere") {
      redirected++;
      return new Response(null);
    }
    const wire = await req.text();
    const id = req.headers.get("X-Whiteboard-Delivery-Id");
    const pending = db
      .query("SELECT status, attempts, envelope_json FROM feedback_deliveries WHERE id = ?")
      .get(id);
    attempts.push({
      wire,
      pending,
      timestamp: req.headers.get("X-Whiteboard-Timestamp"),
      signature: req.headers.get("X-Whiteboard-Signature"),
    });
    if (attempts.length === 1)
      return new Response(null, { status: 302, headers: { Location: "/elsewhere" } });
    retryReceived.resolve();
    await finishRetry.promise;
    return new Response(null, { status: 201 });
  });
  const app = launch(directory, {
    FEEDBACK_TARGETS_JSON: JSON.stringify([
      { id: "hook", url: hook, format: "json", secret: hookKey },
    ]),
  });
  using db = new Database(join(directory, databaseName), { readonly: true });
  const boardId = boardMetadata.parse(
    await (await app.post("/api/boards", { name: "Before", feedbackTargetId: "hook" })).json(),
  ).id;
  const path = `/api/boards/${boardId}`;
  const route = `${path}/feedback`;
  const upload = await fetch(`${app.base}/api/assets`, {
    method: "POST",
    headers: token,
    body: feedbackPng,
  });
  const { sha256 } = await upload.json();
  const initial = await app.post(route, { pngSha256: sha256 });
  expect(initial.status).toBe(502);
  const failed = feedbackDelivery.parse(await initial.json());
  expect(failed).toMatchObject({
    status: "failed",
    attempts: 1,
    httpStatus: 302,
    lastError: "Feedback target returned HTTP 302",
  });
  expect(redirected).toBe(0);
  const first = attempts[0];
  if (!first) throw new Error("Missing first attempt");
  expect(feedbackEnvelope.parse(JSON.parse(first.wire)).selectionBounds).toBeNull();
  expect(first.pending).toEqual({ status: "pending", attempts: 1, envelope_json: first.wire });
  expect(app.instance.assets.collect(Date.now() + 2 * 60 * 60 * 1000)).toBe(0);
  await app.patch(path, { name: "After", feedbackTargetId: null });
  await app.post(`${path}/comments`, { body: "Newer comment" });
  const retry = `${route}/${failed.deliveryId}/retry`;
  const response = app.post(retry, {});
  try {
    await retryReceived.promise;
    expect((await app.post(retry, {})).status).toBe(409);
    expect((await app.remove(path)).status).toBe(409);
    expect(await (await app.get(route)).json()).toMatchObject([
      { deliveryId: failed.deliveryId, status: "pending", attempts: 2 },
    ]);
  } finally {
    finishRetry.resolve();
  }
  const retried = await response;
  expect(retried.status).toBe(200);
  expect(feedbackDelivery.parse(await retried.json())).toMatchObject({
    deliveryId: failed.deliveryId,
    attempts: 2,
    status: "delivered",
    httpStatus: 201,
    lastError: null,
  });
  const latest = attempts[1];
  expect(latest?.wire).toBe(first.wire);
  expect(latest?.pending).toEqual({ status: "pending", attempts: 2, envelope_json: first.wire });
  expect(Number(latest?.timestamp)).toBeGreaterThan(Number(first.timestamp));
  expect(latest?.signature).toBe(`sha256=${sign(`${latest?.timestamp}.${first.wire}`)}`);
  expect((await app.post(retry, {})).status).toBe(409);
  expect((await app.remove(path)).status).toBe(204);
  expect(
    db.query("SELECT 1 FROM feedback_deliveries WHERE id = ?").get(failed.deliveryId),
  ).toBeNull();
  expect(app.instance.assets.collect(Date.now() + 2 * 60 * 60 * 1000)).toBe(1);
});

test("stale feedback revisions create no delivery and send no webhook", async () => {
  let requests = 0;
  const hook = receiver(() => {
    requests++;
    return new Response(null, { status: 204 });
  });
  const directory = await fixture();
  const app = launch(directory, {
    FEEDBACK_TARGETS_JSON: JSON.stringify([{ id: "hook", url: hook }]),
  });
  expect(
    (
      await app.post(`${app.path}/batches`, {
        idempotencyKey: "advance",
        baseRevision: 0,
        operations: [{ type: "box", id: "shape", x: 0, y: 0 }],
      })
    ).status,
  ).toBe(200);
  const route = `${app.path}/feedback`;
  const response = await app.post(route, { targetId: "hook", expectedRevision: 0 });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ currentRevision: 1 });
  expect(requests).toBe(0);
  expect(await (await app.get(route)).json()).toEqual([]);
  expect((await app.post(route, { targetId: "hook", expectedRevision: 1 })).status).toBe(200);
  expect(requests).toBe(1);
});

test("feedback retains only the newest 50 completed deliveries and signs only with a secret", async () => {
  const headers: Headers[] = [];
  const hook = receiver((req) => {
    headers.push(req.headers);
    return new Response(null, { status: headers.length === 1 ? 500 : 204 });
  });
  const directory = await fixture();
  const app = launch(directory, {
    FEEDBACK_TARGETS_JSON: JSON.stringify([{ id: "hook", url: hook, format: "json" }]),
  });
  const route = `${app.path}/feedback`;
  const upload = await fetch(`${app.base}/api/assets`, {
    method: "POST",
    headers: token,
    body: feedbackPng,
  });
  const { sha256 } = await upload.json();
  const result = await app.post(route, { targetId: "hook", pngSha256: sha256 });
  expect(result.status).toBe(502);
  const first = feedbackDelivery.parse(await result.json());
  expect(headers[0]?.get("X-Whiteboard-Delivery-Id")).toBe(first.deliveryId);
  expect(headers[0]?.get("X-Whiteboard-Timestamp")).toBeNull();
  expect(headers[0]?.get("X-Whiteboard-Signature")).toBeNull();

  using db = new Database(join(directory, databaseName));
  expect(app.instance.assets.collect(Date.now() + 2 * 60 * 60 * 1000)).toBe(0);

  const ids = [];
  for (let count = 0; count < 50; count++) {
    const response = await app.post(route, { targetId: "hook" });
    expect(response.status).toBe(200);
    ids.push(feedbackDelivery.parse(await response.json()).deliveryId);
  }
  expect(db.query("SELECT id FROM feedback_deliveries ORDER BY rowid").values()).toEqual(
    ids.map((id) => [id]),
  );
  expect((await app.post(`${route}/${first.deliveryId}/retry`, {})).status).toBe(404);
  expect(app.instance.assets.collect(Date.now() + 2 * 60 * 60 * 1000)).toBe(1);
});

test("feedback frees pruned keyed screenshots and replays compacted receipts", async () => {
  let sends = 0;
  const hook = receiver(() => new Response(null, { status: ++sends === 1 ? 500 : 204 }));
  const directory = await fixture();
  const app = launch(directory, {
    FEEDBACK_TARGETS_JSON: JSON.stringify([{ id: "hook", url: hook, format: "json" }]),
  });
  const route = `${app.path}/feedback`;
  const send = (input: object) => app.post(route, { targetId: "hook", ...input });
  const receipts = [];
  for (let i = 0; i < 52; i++) {
    // The tEXt chunk makes each screenshot a distinct PNG asset.
    const data = Buffer.from(`tEXtDelivery\0${i}`);
    const chunk = Buffer.alloc(data.length + 8);
    chunk.writeUInt32BE(data.length - 4);
    data.copy(chunk, 4);
    chunk.writeUInt32BE(Bun.hash.crc32(data), data.length + 4);
    const upload = await fetch(`${app.base}/api/assets`, {
      method: "POST",
      headers: token,
      body: Buffer.concat([feedbackPng.subarray(0, -12), chunk, feedbackPng.subarray(-12)]),
    });
    expect(upload.status).toBe(201);
    const { sha256 } = await upload.json();
    const response = await send({ idempotencyKey: `key-${i}`, pngSha256: sha256 });
    expect(response.status).toBe(i === 0 ? 502 : 200);
    receipts.push(feedbackDelivery.parse(await response.json()));
  }
  expect((await send({})).status).toBe(200);
  using db = new Database(join(directory, databaseName));
  const rows = db
    .query(
      "SELECT id FROM feedback_deliveries WHERE envelope_json = '' AND screenshot_sha256 IS NULL ORDER BY rowid",
    )
    .values();
  expect(rows).toEqual(receipts.slice(0, 3).map(({ deliveryId }) => [deliveryId]));
  expect(app.instance.assets.collect(Date.now() + 2 * 60 * 60 * 1000)).toBe(3);
  const [first, second, third, retained] = receipts;
  if (!first || !second || !third || !retained) throw new Error("Missing feedback receipts");
  for (const { pngSha256 } of [first, second, third]) {
    expect((await app.get(`/api/assets/${pngSha256}`)).status).toBe(404);
  }
  expect((await app.get(`/api/assets/${retained.pngSha256}`)).status).toBe(200);
  const replay = await send({ idempotencyKey: "key-0", pngSha256: first.pngSha256 });
  expect(replay.status).toBe(502);
  expect(feedbackDelivery.parse(await replay.json())).toEqual({ ...first, pngSha256: null });
  expect((await app.post(`${route}/${first.deliveryId}/retry`, {})).status).toBe(404);
  expect(sends).toBe(53);

  db.run(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 450)
    INSERT INTO feedback_deliveries
      (id, board_id, target_id, status, attempts, envelope_json, created_at, updated_at, idempotency_key)
    SELECT 'old-' || i, 'default', 'hook', 'delivered', 1, '{}', i, i, 'old-' || i FROM n`);
  expect((await send({})).status).toBe(200);
  expect(
    db.query("SELECT COUNT(*) FROM feedback_deliveries WHERE idempotency_key IS NOT NULL").values(),
  ).toEqual([[500]]);
  expect(
    db.query("SELECT id FROM feedback_deliveries WHERE id IN ('old-1', 'old-2', 'old-3')").values(),
  ).toEqual([["old-3"]]);
});

test("a second server cannot recover deliveries in an active data directory", async () => {
  const received = Promise.withResolvers<string | null>();
  const complete = Promise.withResolvers<void>();
  const hook = receiver(async (req) => {
    received.resolve(req.headers.get("X-Whiteboard-Delivery-Id"));
    await complete.promise;
    return new Response(null, { status: 204 });
  });
  const directory = await fixture();
  const env = {
    FEEDBACK_TARGETS_JSON: JSON.stringify([
      { id: "hook", url: hook, format: "json", secret: hookKey },
    ]),
  };
  const app = launch(directory, env);
  const route = `${app.path}/feedback`;
  const delivery = app.post(route, { targetId: "hook" });
  try {
    const id = await received.promise;
    expect(id).toBeTruthy();
    expect(() => launch(directory, env)).toThrow("DATA_DIR is already in use");
    expect(await (await app.get(route)).json()).toMatchObject([
      { deliveryId: id, status: "pending", attempts: 1, lastError: null },
    ]);
  } finally {
    complete.resolve();
  }
  expect((await delivery).status).toBe(200);
  await app.shutdown();

  const restarted = launch(directory, env);
  expect(await (await restarted.get(route)).json()).toMatchObject([{ status: "delivered" }]);
});

test("startup marks interrupted deliveries failed and outbound timeouts are recorded", async () => {
  const complete = Promise.withResolvers<void>();
  const hook = receiver(async () => {
    await complete.promise;
    return new Response(null);
  });
  const directory = await fixture();
  const env = {
    FEEDBACK_TARGETS_JSON: JSON.stringify([{ id: "timeout", url: hook, timeoutMs: 50 }]),
  };
  const app = launch(directory, env);
  const route = `${app.path}/feedback`;
  let failed: ReturnType<typeof feedbackDelivery.parse>;
  try {
    const result = await app.post(route, { targetId: "timeout" });
    expect(result.status).toBe(502);
    failed = feedbackDelivery.parse(await result.json());
    expect(failed).toMatchObject({
      status: "failed",
      lastError: "Feedback target timed out",
      httpStatus: null,
    });
  } finally {
    complete.resolve();
  }

  await app.shutdown();
  {
    using db = new Database(join(directory, databaseName));
    db.run("UPDATE feedback_deliveries SET status = 'pending', last_error = NULL WHERE id = ?", [
      failed.deliveryId,
    ]);
  }
  const restarted = launch(directory, env);
  expect(await (await restarted.get(route)).json()).toMatchObject([
    {
      deliveryId: failed.deliveryId,
      status: "failed",
      lastError: "Interrupted by server restart",
      attempts: 1,
    },
  ]);
  expect((await restarted.post(`${route}/${failed.deliveryId}/retry`, {})).status).toBe(200);
});

test("the metadata migration preserves a pre-M2 board and scene", async () => {
  const directory = await fixture();
  {
    using db = new Database(join(directory, databaseName), { create: true });
    db.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
      INSERT INTO schema_migrations VALUES (1), (2);
      CREATE TABLE projects (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES projects(id), slug TEXT NOT NULL, name TEXT NOT NULL);
      INSERT INTO projects VALUES ('default', NULL, 'default', 'Default');
      CREATE TABLE boards (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
      INSERT INTO boards VALUES ('default', 'default', 'default', 'Legacy board', 7);
      CREATE TABLE board_layers (board_id TEXT NOT NULL REFERENCES boards(id), id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (board_id, id));
      CREATE TABLE board_elements (board_id TEXT NOT NULL REFERENCES boards(id), id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (board_id, id));
      CREATE TABLE board_tombstones (board_id TEXT NOT NULL REFERENCES boards(id), id TEXT NOT NULL, version INTEGER NOT NULL, versionNonce INTEGER NOT NULL, deletedAt INTEGER NOT NULL, deleted_revision INTEGER NOT NULL, PRIMARY KEY (board_id, id));
      CREATE TABLE board_commands (board_id TEXT NOT NULL REFERENCES boards(id), channel TEXT NOT NULL, command_id TEXT NOT NULL, digest TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY (board_id, channel, command_id));
      CREATE TABLE assets (sha256 TEXT PRIMARY KEY, mime TEXT NOT NULL, size INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, uploaded_at INTEGER NOT NULL);
    `);
    db.run("INSERT INTO board_elements VALUES ('default', 'shape', ?)", [
      JSON.stringify({
        ...geometry,
        id: "shape",
        type: "rectangle",
        version: 3,
        versionNonce: 0,
        isDeleted: false,
      }),
    ]);
  }
  const app = launch(directory);
  expect(await app.snapshot()).toMatchObject({
    id: "default",
    slug: "default",
    projectId: "default",
    name: "Legacy board",
    revision: 7,
    description: "",
    archivedAt: null,
    feedbackTargetId: null,
    createdAt: expect.any(Number),
    elements: [{ id: "shape", version: 3 }],
  });
  using db = new Database(join(directory, databaseName), { readonly: true });
  expect(db.query("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
    { version: 1 },
    { version: 2 },
    { version: 3 },
    { version: 4 },
    { version: 5 },
  ]);
});

test("multipart streams split delimiters and retains delimiter-like screenshot bytes", async () => {
  const directory = await fixture();
  using db = openDatabase(directory);
  const assets = new Assets(db, directory);
  const marker = "boundary";
  const png = Buffer.concat([
    feedbackPng,
    Buffer.from(`\r\n--${marker}X-\r\n--${marker}\xad\xad`, "latin1"),
  ]);
  const wire = Buffer.concat([
    Buffer.from(
      `--${marker}\r\nContent-Disposition: form-data; name="screenshot"; filename="screen.png"\r\n\r\n`,
    ),
    png,
    Buffer.from(
      `\r\n--${marker}\r\nContent-Disposition: form-data; name="payload"\r\n\r\n{"note":"ä"}\r\n--${marker}--\r\n`,
    ),
  ]);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= wire.length) controller.close();
      else controller.enqueue(wire.subarray(offset, ++offset));
    },
  });
  const result = await readFeedback(
    new Request("http://localhost", {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary="${marker}"` },
      body,
    }),
    assets,
    () => () => {},
  );
  expect(result.note).toBe("ä");
  expect(result.pngSha256).toBe(new Bun.CryptoHasher("sha256").update(png).digest("hex"));
});

test("semantic updates preserve element data, validate results and report version conflicts", async () => {
  const app = launch(await fixture());
  const route = `${app.path}/batches`;
  const create = {
    idempotencyKey: "create",
    baseRevision: 0,
    operations: [
      { type: "frame", id: "frame", name: "First", origin: "delivery" },
      {
        type: "text",
        id: "text",
        x: 5,
        y: 10,
        text: "First",
        frameId: "frame",
        origin: "delivery",
      },
    ],
  };
  const initial = await app.post(route, { ...create, elements: [] });
  expect(initial.status).toBe(400);
  const created = agentBatchResult.parse(await (await app.post(route, create)).json());
  const text = created.canonicalElements.find((el) => el.id === "text");
  if (!text || text.isDeleted) throw new Error("Missing test text");
  expect(originOf(text)).toBe("delivery");

  const customData = {
    plugin: { nested: [1, { enabled: true }] },
    whiteboard: { layerId: "notes", extra: ["keep"], origin: "delivery" },
  };
  const prior = {
    ...text,
    version: 2,
    versionNonce: 421,
    customData,
    groupIds: ["g"],
    extra: { value: 42 },
  };
  expect(
    (
      await app.post(route, {
        idempotencyKey: "raw",
        operations: [{ type: "raw", id: text.id, expectedVersion: 1, element: prior }],
      })
    ).status,
  ).toBe(200);

  const update = {
    idempotencyKey: "update",
    operations: [
      {
        type: "update",
        id: "text",
        expectedVersion: 2,
        text: "New",
        origin: "new-delivery",
        locked: true,
        x: 55,
        frameId: null,
        opacity: 60,
      },
    ],
  };
  const response = await app.post(route, update);
  expect(response.status).toBe(200);
  const result = agentBatchResult.parse(await response.json());
  expect(result.canonicalElements).toEqual([
    {
      ...prior,
      version: 3,
      text: "New",
      originalText: "New",
      customData: {
        ...customData,
        whiteboard: { ...customData.whiteboard, origin: "new-delivery" },
      },
      locked: true,
      x: 55,
      frameId: null,
      opacity: 60,
    },
  ]);
  expect(agentBatchResult.parse(await (await app.post(route, update)).json())).toEqual({
    ...result,
    replayed: true,
  });
  const patch = (id: string, expectedVersion: number, fields: object = { locked: true }) =>
    app.post(route, {
      idempotencyKey: "failed",
      operations: [{ type: "update", id, expectedVersion, ...fields }],
    });
  expect((await patch("text", 2)).status).toBe(409);
  expect((await patch("missing", 2)).status).toBe(404);
  expect((await patch("text", 3, { text: "data:image/png;base64,abc" })).status).toBe(400);
  expect((await patch("text", 3, { frameId: "missing" })).status).toBe(400);
  expect((await app.snapshot()).revision).toBe(3);
  expect(
    (
      await app.post(route, {
        idempotencyKey: "delete",
        operations: [{ type: "delete", id: "text", expectedVersion: 3 }],
      })
    ).status,
  ).toBe(200);
  expect((await patch("text", 4)).status).toBe(404);
});

test("board reads summarize live content and paginate combined element filters", async () => {
  const app = launch(await fixture());
  const summary = async () =>
    boardSummary.parse(await (await app.get(`${app.path}/summary`)).json());
  expect(await summary()).toMatchObject({
    revision: 0,
    bounds: null,
    elementCount: 0,
    countsByType: {},
    frames: [],
    textItems: [],
  });
  const route = `${app.path}/batches`;
  const response = await app.post(route, {
    idempotencyKey: "diagram",
    baseRevision: 0,
    operations: [
      { type: "frame", id: "frame", name: "Plan", width: 500, height: 300 },
      { type: "box", id: "b", frameId: "frame", origin: "delivery", width: 70, height: 80, x: 25 },
      {
        type: "box",
        id: "a",
        frameId: "frame",
        origin: "delivery",
        width: 70,
        height: 80,
        x: 20,
        text: "W".repeat(200),
      },
      { type: "box", id: "outside", origin: "delivery", x: 800 },
      { type: "box", id: "discard", frameId: "frame", origin: "delivery", x: 200 },
      { type: "arrow", id: "arrow", startId: "a" },
    ],
  });
  expect(response.status).toBe(200);
  expect(agentBatchResult.parse(await response.json()).diagnostics).toEqual([
    { type: "text_overflow", elementId: "a_text", containerId: "a" },
    { type: "overlap", elementIds: ["a", "b"] },
  ]);
  const next = await app.post(route, {
    idempotencyKey: "adjust",
    baseRevision: 1,
    operations: [
      { type: "update", id: "b", x: 100 },
      { type: "delete", id: "discard" },
      { type: "delete", id: "a" },
    ],
  });
  expect(next.status).toBe(200);
  expect(agentBatchResult.parse(await next.json()).diagnostics).toEqual([
    { type: "broken_arrow_reference", elementId: "arrow", endpoint: "start" },
    { type: "text_overflow", elementId: "a_text" },
  ]);
  expect(
    (
      await app.post(route, {
        idempotencyKey: "replace",
        baseRevision: 2,
        operations: [
          {
            type: "box",
            id: "a",
            frameId: "frame",
            origin: "delivery",
            width: 70,
            height: 80,
            x: 20,
          },
        ],
      })
    ).status,
  ).toBe(200);

  const comments = `${app.path}/comments`;
  const resolved = boardComment.parse(await (await app.post(comments, { body: "Done" })).json());
  expect((await app.patch(`${comments}/${resolved.id}`, { resolved: true })).status).toBe(200);
  expect((await app.post(comments, { body: "Pending" })).status).toBe(201);
  expect(await summary()).toEqual({
    boardId: "default",
    name: "Whiteboard",
    revision: 3,
    elementCount: 6,
    countsByType: { frame: 1, rectangle: 3, arrow: 1, text: 1 },
    frames: [
      { id: "frame", name: "Plan", bounds: { x: 0, y: 0, width: 500, height: 300 }, childCount: 3 },
    ],
    textItems: [{ id: "a_text", text: `${"W".repeat(159)}…`, containerId: null }],
    arrowCount: 1,
    commentCounts: { open: 1, resolved: 1 },
    bounds: { x: 0, y: 0, width: 960, height: 300 },
  });

  const filtered = `${app.path}/elements?type=rectangle&frameId=frame&origin=delivery&ids=b,discard,a,outside&limit=1`;
  const page = async (url: string) => boardElementsPage.parse(await (await app.get(url)).json());
  const first = await page(filtered);
  expect(first).toMatchObject({ revision: 3, total: 2, nextCursor: 1, elements: [{ id: "a" }] });
  expect(await page(`${filtered}&cursor=${first.nextCursor}`)).toMatchObject({
    revision: 3,
    total: 2,
    nextCursor: null,
    elements: [{ id: "b" }],
  });
  expect(await page(`${filtered}&cursor=2`)).toEqual({
    revision: 3,
    total: 2,
    nextCursor: null,
    elements: [],
  });
  for (const query of ["limit=501", "limit=0", "cursor=-1", "ids=b,,a", "type=invalid"]) {
    expect((await app.get(`${app.path}/elements?${query}`)).status).toBe(400);
  }
  for (const path of ["elements", "summary"]) {
    expect((await app.get(`/api/boards/missing/${path}`)).status).toBe(404);
    expect((await fetch(`${app.base}${app.path}/${path}`)).status).toBe(401);
  }
});

test("browser receipt retention keeps the newest 200 per board and preserves agent and restore keys", async () => {
  const directory = await fixture();
  const app = launch(directory);
  const batch = { elements: [{ id: "deleted", isDeleted: true, version: 1, versionNonce: 0 }] };
  const sync = (board: string, batchId: string) =>
    app.post(`${board}/sync`, {
      ...batch,
      batchId,
      senderClientId: "browser",
      baseRevision: 0,
    });
  const other = boardMetadata.parse(
    await (await app.post("/api/boards", { name: "Other" })).json(),
  );
  expect((await sync(`/api/boards/${other.id}`, "other")).status).toBe(200);
  const agent = {
    idempotencyKey: "retained-agent",
    baseRevision: 0,
    operations: [{ type: "box", id: "box" }],
  };
  expect((await app.post(`${app.path}/batches`, agent)).status).toBe(200);
  const [{ id: snapshot } = { id: "" }] = (await (
    await app.get(`${app.path}/snapshots`)
  ).json()) as { id: string }[];
  const restore = { idempotencyKey: "retained-restore", expectedRevision: 1 };
  const restoreRoute = `${app.path}/snapshots/${snapshot}/restore`;
  expect((await app.post(restoreRoute, restore)).status).toBe(200);
  for (let i = 0; i < 202; i++) {
    expect((await sync(app.path, `sync-${i}`)).status).toBe(200);
  }
  using db = new Database(join(directory, databaseName), { readonly: true });
  const receipts = db
    .query(
      "SELECT command_id FROM board_commands WHERE board_id = 'default' AND channel = 'browser' ORDER BY rowid",
    )
    .values();
  expect(receipts).toEqual(Array.from({ length: 200 }, (_, i) => [`sync-${i + 2}`]));
  expect(
    db.query("SELECT board_id FROM board_commands WHERE command_id = 'other'").values(),
  ).toEqual([[other.id]]);
  expect(ack.parse(await (await sync(app.path, "sync-2")).json()).replayed).toBe(true);
  expect(ack.parse(await (await app.post(`${app.path}/batches`, agent)).json()).replayed).toBe(
    true,
  );
  expect(ack.parse(await (await app.post(restoreRoute, restore)).json()).replayed).toBe(true);
});

test("image GC expires the undo link and collects the image when its last snapshot expires", async () => {
  const directory = await fixture();
  const app = launch(directory);
  const upload = await fetch(`${app.base}/api/assets`, {
    method: "POST",
    headers: token,
    body: svg,
  });
  expect(upload.status).toBe(201);
  const { sha256 } = (await upload.json()) as { sha256: string };
  const route = `${app.path}/batches`;
  const submit = (baseRevision: number, operation: object) =>
    app.post(route, {
      idempotencyKey: `agent-${baseRevision}`,
      baseRevision,
      operations: [operation],
    });
  expect((await submit(0, { type: "image", id: "image", fileId: sha256 })).status).toBe(200);
  expect((await submit(1, { type: "delete", id: "image" })).status).toBe(200);
  using db = new Database(join(directory, databaseName), { readonly: true });
  const links = () =>
    db.query("SELECT kind FROM board_assets WHERE sha256 = ? ORDER BY kind").values(sha256);
  const recent = Date.now();
  const afterGrace = recent + 3_600_001;
  expect(app.instance.assets.collect(recent)).toBe(0);
  expect(links()).toEqual([["snapshot"], ["tombstone"]]);
  expect(app.instance.assets.collect(afterGrace)).toBe(0);
  expect(links()).toEqual([["snapshot"]]);
  for (let revision = 2; revision < 22; revision++) {
    expect((await submit(revision, { type: "box", id: `box-${revision}` })).status).toBe(200);
  }
  expect(links()).toEqual([]);
  expect(app.instance.assets.collect(afterGrace)).toBe(1);
  expect((await app.get(`/api/assets/${sha256}`)).status).toBe(404);
  expect((await app.snapshot()).tombstones).toMatchObject([{ id: "image", deletedRevision: 2 }]);
});

test("semantic updates validate patch fields and keep bound labels centered", async () => {
  const app = launch(await fixture());
  const route = `${app.path}/batches`;
  const send = (idempotencyKey: string, baseRevision: number, operations: object[]) =>
    app.post(route, { idempotencyKey, baseRevision, operations });
  const seed = await send("seed", 0, [
    { type: "box", id: "box", text: "Old" },
    { type: "box", id: "plain" },
    { type: "arrow", id: "arrow" },
  ]);
  expect(seed.status).toBe(200);
  const initial = agentBatchResult.parse(await seed.json());
  const originalLabel = initial.canonicalElements.find(({ id }) => id === "box_text");
  if (!originalLabel) throw new Error("Missing bound label");

  for (const patch of [
    { id: "box" },
    { id: "arrow", width: 1 },
    { id: "plain", text: "Unbound" },
    { id: "box", name: "Not a frame" },
  ]) {
    expect((await send("invalid", 1, [{ type: "update", ...patch }])).status).toBe(400);
  }
  expect((await app.snapshot()).revision).toBe(1);

  const moved = await send("move", 1, [
    { type: "update", id: "box", x: 200, y: 100, text: "New\nLabel" },
  ]);
  expect(moved.status).toBe(200);
  const result = agentBatchResult.parse(await moved.json());
  expect(result.accepted).toEqual(["box", "box_text"]);
  expect(result.canonicalElements.find(({ id }) => id === "box")).not.toHaveProperty("text");
  expect(result.canonicalElements.find(({ id }) => id === "box_text")).toMatchObject({
    version: originalLabel.version + 1,
    containerId: "box",
    text: "New\nLabel",
    originalText: "New\nLabel",
    x: 205,
    y: 121,
  });

  const resized = await send("resize", 2, [{ type: "update", id: "box", width: 200, height: 100 }]);
  expect(resized.status).toBe(200);
  expect((await app.snapshot()).elements.find(({ id }) => id === "box_text")).toMatchObject({
    version: originalLabel.version + 2,
    x: 225,
    y: 127,
    text: "New\nLabel",
  });
});

test("container text updates check the bound label version after a browser edit", async () => {
  const app = launch(await fixture());
  const route = `${app.path}/batches`;
  const seed = await app.post(route, {
    idempotencyKey: "seed",
    baseRevision: 0,
    operations: [{ type: "box", id: "box", text: "Original" }],
  });
  expect(seed.status).toBe(200);
  const elements = agentBatchResult.parse(await seed.json()).canonicalElements;
  const box = elements.find(({ id }) => id === "box");
  const label = elements.find(({ id }) => id === "box_text");
  if (!box || !label || label.isDeleted) throw new Error("Missing box label");
  const browser = await connect(app.base, 1, await browserIdentity(app.base));
  browser.send("edit-label", 1, [
    {
      ...label,
      version: label.version + 1,
      text: "Browser edit",
      originalText: "Browser edit",
    },
  ]);
  expect(await browser.next("ack")).toMatchObject({ revision: 2, accepted: [label.id] });

  const edit = { type: "update", id: box.id, expectedVersion: box.version, text: "Agent edit" };
  const submit = (operation: object, baseRevision?: number) =>
    app.post(route, { idempotencyKey: "edit-box", baseRevision, operations: [operation] });
  const stale = { ...edit, expectedTextVersion: label.version };
  for (const baseRevision of [undefined, 2]) {
    const response = await submit(stale, baseRevision);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ currentRevision: 2 });
  }
  expect((await submit(edit)).status).toBe(400);
  expect(
    (await submit({ ...edit, text: undefined, expectedTextVersion: label.version + 1 })).status,
  ).toBe(400);
  expect((await app.snapshot()).elements).toContainEqual(
    expect.objectContaining({ id: label.id, text: "Browser edit", version: label.version + 1 }),
  );
  expect((await submit({ ...edit, expectedTextVersion: label.version + 1 })).status).toBe(200);
  const updated = (await app.snapshot()).elements.find(({ id }) => id === label.id);
  expect(updated).toMatchObject({ text: "Agent edit", version: label.version + 2 });
  expect(updated).not.toHaveProperty("expectedTextVersion");
  expect((await app.snapshot()).elements.find(({ id }) => id === box.id)).not.toHaveProperty(
    "expectedTextVersion",
  );
});

test("agent batches report version conflicts before missing live updates in either order", async () => {
  const app = launch(await fixture());
  const route = `${app.path}/batches`;
  const submit = (idempotencyKey: string, operations: object[], baseRevision?: number) =>
    app.post(route, { idempotencyKey, operations, baseRevision });
  expect(
    (
      await submit(
        "seed",
        [
          { type: "box", id: "live", text: "Label" },
          { type: "delete", id: "deleted" },
        ],
        0,
      )
    ).status,
  ).toBe(200);
  const missing = { type: "update", id: "missing", expectedVersion: 0, x: 1 };
  expect((await submit("missing", [missing])).status).toBe(404);
  for (const stale of [
    { type: "update", id: "live", expectedVersion: 0, x: 1 },
    { type: "update", id: "live", expectedVersion: 2, expectedTextVersion: 0, text: "Stale" },
    { type: "update", id: "deleted", expectedVersion: 0, x: 1 },
  ]) {
    const first = await submit("conflict", [missing, stale]);
    const second = await submit("conflict", [stale, missing]);
    expect([first.status, second.status]).toEqual([409, 409]);
    expect(await first.json()).toEqual(await second.json());
  }
  expect((await submit("conflict", [{ ...missing, expectedVersion: 1 }], 0)).status).toBe(409);
  expect((await app.snapshot()).revision).toBe(1);
});

test("deleting an arrow target reports the binding repaired by the server", async () => {
  const app = launch(await fixture());
  const route = `${app.path}/batches`;
  const submit = (idempotencyKey: string, baseRevision: number, operations: object[]) =>
    app.post(route, { idempotencyKey, baseRevision, operations });
  expect(
    (
      await submit("seed", 0, [
        { type: "box", id: "target" },
        { type: "arrow", id: "arrow", endId: "target" },
      ])
    ).status,
  ).toBe(200);
  for (const replayed of [undefined, true]) {
    const response = await submit("delete", 1, [{ type: "delete", id: "target" }]);
    expect(response.status).toBe(200);
    const result = agentBatchResult.parse(await response.json());
    if (replayed) expect(result.replayed).toBe(true);
    else expect(result.replayed).toBeUndefined();
    expect(result.diagnostics).toEqual([
      { type: "broken_arrow_reference", elementId: "arrow", endpoint: "end" },
    ]);
    expect(result.canonicalElements).toContainEqual(
      expect.objectContaining({ id: "arrow", endBinding: null }),
    );
  }
});

test("agent layout diagnostics prioritize changed shapes on boards with free arrows", async () => {
  const app = launch(await fixture());
  const route = `${app.path}/batches`;
  expect(
    (
      await app.post(route, {
        idempotencyKey: "seed",
        baseRevision: 0,
        operations: [
          ...Array.from({ length: 25 }, (_, i) => ({ type: "arrow", id: `arrow-${i}` })),
          { type: "box", id: "old-a", x: 800, text: "W".repeat(200) },
          { type: "box", id: "old-b", x: 805 },
        ],
      })
    ).status,
  ).toBe(200);

  const batch = {
    idempotencyKey: "new-shapes",
    baseRevision: 1,
    operations: [
      { type: "box", id: "new-a", text: "W".repeat(200) },
      { type: "box", id: "new-b", x: 10 },
    ],
  };
  for (const replayed of [undefined, true] as const) {
    const response = await app.post(route, batch);
    expect(response.status).toBe(200);
    const result = agentBatchResult.parse(await response.json());
    if (replayed) expect(result.replayed).toBe(true);
    else expect(result.replayed).toBeUndefined();
    expect(result.diagnostics).toEqual([
      { type: "text_overflow", elementId: "new-a_text", containerId: "new-a" },
      { type: "overlap", elementIds: ["new-a", "new-b"] },
    ]);
  }
});

test("feedback replays pending and delivered receipts and includes frame children and labels in bounds", async () => {
  const started = Promise.withResolvers<unknown>();
  const release = Promise.withResolvers<void>();
  let sends = 0;
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      sends++;
      started.resolve(await req.json());
      await release.promise;
      return new Response(null, { status: 204 });
    },
  });
  const directory = await fixture();
  const app = launch(directory, {
    FEEDBACK_TARGETS_JSON: JSON.stringify([{ id: "hook", url: receiver.url.href, format: "json" }]),
  });
  const route = `${app.path}/feedback`;
  const input = {
    idempotencyKey: "same-feedback",
    targetId: "hook",
    expectedRevision: 2,
    selectedIds: ["frame"],
  };
  try {
    const batch = (idempotencyKey: string, baseRevision: number, operations: object[]) =>
      app.post(`${app.path}/batches`, { idempotencyKey, baseRevision, operations });
    expect(
      (
        await batch("seed", 0, [
          { type: "frame", id: "frame", width: 100, height: 100 },
          { type: "box", id: "box", frameId: "frame", x: 90, text: "Child" },
        ])
      ).status,
    ).toBe(200);
    expect(
      (await batch("label", 1, [{ type: "update", id: "box_text", frameId: null, x: 270 }])).status,
    ).toBe(200);

    const posting = app.post(route, input);
    const envelope = feedbackEnvelope.parse(
      await Promise.race([
        started.promise,
        posting.then(async (response) => {
          throw new Error(await response.clone().text());
        }),
      ]),
    );
    expect(envelope.screenshotScope).toBe("none");
    expect(envelope.selectionBounds).toEqual({ x: 0, y: 0, width: 420, height: 100 });

    const duplicate = await app.post(route, input);
    expect(duplicate.status).toBe(202);
    expect(feedbackDelivery.parse(await duplicate.json())).toMatchObject({
      deliveryId: envelope.deliveryId,
      status: "pending",
    });
    release.resolve();
    const first = await posting;
    expect(first.status).toBe(200);
    const receipt = feedbackDelivery.parse(await first.json());
    expect(receipt.deliveryId).toBe(envelope.deliveryId);

    expect(
      (await batch("edit", 2, [{ type: "update", id: "frame", name: "Changed" }])).status,
    ).toBe(200);
    const repeated = await app.post(route, input);
    expect(repeated.status).toBe(200);
    expect(feedbackDelivery.parse(await repeated.json())).toEqual(receipt);
    expect(sends).toBe(1);
    expect(await (await app.get(route)).json()).toEqual([receipt]);
  } finally {
    release.resolve();
    await receiver.stop(true);
  }
});
