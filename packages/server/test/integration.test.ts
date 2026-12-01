import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSET_LIMIT, REST_LIMIT, WS_LIMIT, ack, scene, serverEvent } from "@whiteboard/shared";
import type { Element } from "@whiteboard/shared";
import { restoreBackup } from "../src/assets";
import { databaseName } from "../src/database";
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
    expectedVersions: { right: right.version },
    elements: [{ ...right, x: 300, version: right.version + 1 }],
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
    (await app.post(route, { idempotencyKey: "create", baseRevision: 0, elements: [rect] })).status,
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
      expectedVersions: { [rect.id]: 1 },
      elements: [{ ...rect, versionNonce: 1 }],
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
            expectedVersions: { target: revision },
            elements: [{ ...target, x: revision, version: revision + 1 }],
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
    elements: ["last-delete", "exhausted"].map((id, i) => ({
      ...geometry,
      id,
      type: "rectangle",
      isDeleted: false,
      version: Number.MAX_SAFE_INTEGER - 2 + i,
      versionNonce: 0,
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
          elements: [raw],
        })
      ).status,
    ).toBe(400);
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
  expect(
    (
      await app.post(`${app.path}/batches`, {
        idempotencyKey: "stale-restore-el",
        baseRevision: 2,
        expectedVersions: { target: 2 },
        elements: [{ ...created, version: 2, versionNonce: 10, isDeleted: false }],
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
