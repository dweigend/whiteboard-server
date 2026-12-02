import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentBatchResult,
  assetMetadata,
  boardComment,
  boardElementsPage,
  boardMetadata,
  boardSummary,
  feedbackDelivery,
  feedbackDeliveryHistoryEntry,
  feedbackEnvelope,
  importMermaidResult,
  originOf,
  project,
} from "@whiteboard/shared";
import { WhiteboardClient } from "@whiteboard/shared/client";
import { mcpAccept, mcpProtocolHeader, mcpResponse, mcpTools } from "@whiteboard/shared/mcp";
import { startServer } from "../src/server";

const token = "mcp-fixture-token";
const protocolVersion = "2025-11-25";
const initialize = {
  protocolVersion,
  capabilities: {},
  clientInfo: { name: "whiteboard-integration", version: "1.0.0" },
};
const authorization = { Authorization: `Bearer ${token}` };
const shutdown: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of shutdown.splice(0).reverse()) await cleanup();
});

async function fixture(extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "whiteboard-mcp-"));
  shutdown.push(() => rm(root, { force: true, recursive: true }));
  const server = startServer({
    HOST: "127.0.0.1",
    PORT: "0",
    AUTH_MODE: "token",
    WHITEBOARD_API_TOKEN: token,
    DATA_DIR: join(root, "store"),
    ...extra,
  });
  shutdown.push(() => server.stop());
  const url = server.url.origin;
  const client = new WhiteboardClient({ url, token });
  const endpoint = `${url}/mcp`;

  return { root, url, client, endpoint };
}

function request(method: string, id?: number | string, params?: Record<string, unknown>) {
  return JSON.stringify({ jsonrpc: "2.0", method, id, params });
}

function result(raw: unknown, id: number | string) {
  const reply = mcpResponse.parse(raw);
  expect(reply.id).toBe(id);
  if ("error" in reply) throw new Error(JSON.stringify(reply.error));
  return reply.result;
}

async function connect(client: WhiteboardClient) {
  const response = await client.postMcp(request("initialize", 1, initialize));
  expect(response.status).toBe(200);
  expect(result(await response.json(), 1)).toMatchObject({
    protocolVersion,
    capabilities: { tools: {} },
  });
  const notification = await client.postMcp(request("notifications/initialized"), protocolVersion);
  expect(notification.status).toBe(202);
  expect(await notification.text()).toBe("");
  let id = 1;
  async function rpc(method: string, params?: Record<string, unknown>) {
    const current = ++id;
    const response = await client.postMcp(request(method, current, params), protocolVersion);
    expect(response.status).toBe(200);
    return result(await response.json(), current);
  }
  async function callTool(name: keyof typeof mcpTools, args: Record<string, unknown>) {
    const reply = await rpc("tools/call", { name, arguments: args });
    expect(reply.isError).toBeUndefined();
    return reply.structuredContent;
  }
  return { rpc, callTool };
}

function cliProcess(url: string, args: string[], stdin: "pipe" | "ignore" = "ignore") {
  return Bun.spawn([process.execPath, "packages/cli/src/bin.ts", ...args], {
    cwd: join(import.meta.dir, "../../.."),
    env: { ...process.env, WHITEBOARD_URL: url, WHITEBOARD_API_TOKEN: token },
    stdin,
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function cli(url: string, ...args: string[]) {
  const child = cliProcess(url, args);
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`whiteboard ${args[0]} exited ${code}: ${error}`);
  expect(error).toBe("");
  return JSON.parse(output) as unknown;
}

test("HTTP MCP negotiates, advertises callable tool schemas, and applies the API security checks", async () => {
  const { endpoint, client, url } = await fixture();
  const post = (headers: Record<string, string>, body = request("initialize", 1, initialize)) =>
    fetch(endpoint, {
      method: "POST",
      headers: { Accept: mcpAccept, "Content-Type": "application/json", ...headers },
      body,
    });

  expect((await post({})).status).toBe(401);
  expect((await post({ Authorization: "Bearer wrong" })).status).toBe(401);
  expect((await post({ Origin: "https://foreign.invalid" })).status).toBe(403);
  expect((await post({ ...authorization, Origin: "https://foreign.invalid" })).status).toBe(403);
  expect((await post({ ...authorization, Host: "foreign.invalid" })).status).toBe(403);
  expect((await post({ ...authorization, Origin: url })).status).toBe(200);
  expect((await post({ ...authorization, "Content-Type": "text/plain" })).status).toBe(400);
  expect((await post({ ...authorization, [mcpProtocolHeader]: "unsupported" })).status).toBe(400);
  expect(
    (await fetch(endpoint, { headers: { ...authorization, Origin: "https://foreign.invalid" } }))
      .status,
  ).toBe(403);
  const get = await fetch(endpoint, { headers: { ...authorization, Accept: "text/event-stream" } });
  expect(get.status).toBe(405);
  expect(get.headers.get("allow")).toBe("POST");

  const malformed = await post(authorization, "{");
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toMatchObject({ id: null, error: { code: -32700 } });

  const { rpc: call } = await connect(client);
  expect(await call("ping")).toEqual({});
  const listed = await call("tools/list");
  expect(listed.tools).toEqual(
    Object.keys(mcpTools).map((name) =>
      expect.objectContaining({
        name,
        inputSchema: expect.objectContaining({ type: "object" }),
      }),
    ),
  );
  expect(listed.tools).toContainEqual(
    expect.objectContaining({
      name: "apply_board_operations",
      inputSchema: expect.objectContaining({
        required: expect.arrayContaining(["boardId", "operations", "idempotencyKey"]),
      }),
    }),
  );
  expect(await call("tools/call", { name: "list_projects" })).toMatchObject({
    structuredContent: { projects: [expect.objectContaining({ id: "default" })] },
  });
  expect(
    await call("tools/call", {
      name: "get_board_elements",
      arguments: { boardId: "default", limit: 0 },
    }),
  ).toMatchObject({ isError: true });
});

test("MCP list_library reads personal library items with filters and pagination", async () => {
  const { client } = await fixture();
  const { rpc, callTool } = await connect(client);
  const initial = await rpc("tools/list");
  expect(initial.tools).toContainEqual(
    expect.objectContaining({ name: "list_library", annotations: { readOnlyHint: true } }),
  );
  const batch = await client.applyBoardOperations("default", {
    baseRevision: 0,
    idempotencyKey: "library-shape",
    operations: [{ type: "box", id: "shape" }],
  });
  const item = await client.createLibraryItem({
    name: "Example",
    category: "Templates",
    elements: batch.canonicalElements.filter((element) => !element.isDeleted),
  });
  const filters = { q: "EXAMPLE", category: "Templates", limit: 1 };
  expect(await callTool("list_library", filters)).toEqual(await client.listLibrary(filters));
  expect(await callTool("list_library", filters)).toEqual({
    items: [item],
    categories: ["Templates"],
    total: 1,
    nextOffset: null,
  });
  expect(await callTool("list_library", { ...filters, offset: 1 })).toEqual({
    items: [],
    categories: ["Templates"],
    total: 1,
    nextOffset: null,
  });
  const updated = await client.patchLibraryItem(item.id, { name: "Revised" });
  expect(await callTool("list_library", {})).toMatchObject({ items: [updated] });
  await client.deleteLibraryItem(item.id);
  expect(await callTool("list_library", {})).toEqual({
    items: [],
    categories: [],
    total: 0,
    nextOffset: null,
  });
});

test("MCP project, board, and comment changes are visible through REST", async () => {
  const { client } = await fixture();
  const { callTool: call } = await connect(client);

  const createdProject = project.parse(await call("create_project", { name: "Review" }));
  expect(await client.listProjects()).toContainEqual(createdProject);
  const filters = { projectId: createdProject.id };
  const board = boardMetadata.parse(await call("create_board", { name: "Notes", ...filters }));
  expect(await call("list_boards", filters)).toEqual({ boards: [board] });
  expect(await client.listBoards(filters)).toEqual([board]);

  const boardId = board.id;
  const comment = boardComment.parse(
    await call("add_comment", {
      boardId,
      body: "Review this",
      anchor: { type: "point", x: 10, y: 20 },
    }),
  );
  expect(await client.listComments(boardId, false)).toEqual([comment]);

  const commentId = comment.id;
  const updated = boardComment.parse(
    await call("update_comment", {
      boardId,
      commentId,
      body: "Reviewed",
      resolved: true,
    }),
  );
  expect(await call("list_comments", { boardId, resolved: true })).toEqual({ comments: [updated] });
  expect(await call("delete_comment", { boardId, commentId })).toEqual({ deleted: true });
  expect(await client.listComments(boardId)).toEqual([]);
});

test("the CLI bridges initialize, notifications, tools/list, and tools/call over stdio", async () => {
  const { url } = await fixture();
  const child = cliProcess(url, ["mcp", "--stdio"], "pipe");
  shutdown.push(async () => {
    if (child.exitCode === null) child.kill();
    await child.exited;
  });
  const stderr = new Response(child.stderr).text();
  const stdin = child.stdin;
  if (typeof stdin === "number" || stdin === undefined) throw new Error("Missing piped stdin");
  const stdout = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  const send = async (line: string) => {
    stdin.write(`${line}\n`);
    await stdin.flush();
  };

  async function receive(id: string) {
    while (!buffer.includes("\n")) {
      const { done, value } = await stdout.read();
      if (done) throw new Error(`stdio ended before ${id}: ${await stderr}`);
      buffer += value;
    }
    const newline = buffer.indexOf("\n");
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    return result(JSON.parse(line), id);
  }

  await send(request("initialize", "init", initialize));
  expect((await receive("init")).protocolVersion).toBe(protocolVersion);
  await send(request("notifications/initialized"));
  await send(request("tools/list", "list"));
  expect((await receive("list")).tools).toHaveLength(Object.keys(mcpTools).length);
  await send(
    request("tools/call", "call", { name: "get_board_summary", arguments: { boardId: "default" } }),
  );
  expect((await receive("call")).structuredContent).toMatchObject({
    boardId: "default",
    revision: 0,
  });
  await stdin.end();
  expect(await stdout.read()).toEqual({ done: true, value: undefined });
  expect(buffer).toBe("");
  expect(await child.exited).toBe(0);
  expect(await stderr).toBe("");
});

const seedPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
const resultPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC",
  "base64",
);

test("an agent reads feedback over MCP, exchanges private PNGs over CLI, and retries an image operation", async () => {
  let delivered: unknown;
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      delivered = await req.json();
      return new Response(null, { status: 204 });
    },
  });
  shutdown.push(() => receiver.stop(true));
  const { root, url, client } = await fixture({
    FEEDBACK_TARGETS_JSON: JSON.stringify([
      { id: "agent", url: receiver.url.href, format: "json" },
    ]),
  });

  // Seed the board and submit feedback through the same HTTP routes as the application.
  const source = await client.uploadAsset(seedPng);
  const { id: boardId } = await client.createBoard({
    name: "Agent handoff",
    feedbackTargetId: "agent",
  });
  const seed = await client.applyBoardOperations(boardId, {
    idempotencyKey: "seed",
    baseRevision: 0,
    operations: [
      {
        type: "image",
        id: "source-image",
        fileId: source.sha256,
        x: 10,
        y: 20,
        width: 30,
        height: 40,
      },
      { type: "box", id: "context", x: 100, y: 100, width: 20, height: 20 },
    ],
  });
  const response = await fetch(`${url}/api/boards/${boardId}/feedback`, {
    method: "POST",
    headers: { ...authorization, "Content-Type": "application/json" },
    body: JSON.stringify({
      expectedRevision: seed.revision,
      selectedIds: ["source-image"],
      pngSha256: source.sha256,
    }),
  });
  expect(response.status).toBe(200);
  const receipt = feedbackDelivery.parse(await response.json());
  const envelope = feedbackEnvelope.parse(delivered);
  expect(envelope).toMatchObject({
    deliveryId: receipt.deliveryId,
    selectionBounds: { x: 10, y: 20, width: 30, height: 40 },
    pngSha256: source.sha256,
  });
  expect((await fetch(`${url}/api/assets/${source.sha256}`)).status).toBe(401);

  const { callTool: call } = await connect(client);

  const history = await call("list_feedback_deliveries", { boardId });
  const delivery = feedbackDeliveryHistoryEntry.parse(
    (history as { deliveries: unknown[] }).deliveries[0],
  );
  expect(delivery).toMatchObject({
    status: "delivered",
    deliveryId: receipt.deliveryId,
    pngSha256: source.sha256,
    boardRevision: seed.revision,
    selectionBounds: envelope.selectionBounds,
  });
  const selected = boardElementsPage.parse(
    await call("get_board_elements", { boardId, ids: delivery.selectedIds }),
  );
  expect(selected.elements.map((element) => element.id)).toEqual(["source-image"]);
  const before = boardSummary.parse(await call("get_board_summary", { boardId }));
  expect(before.elementCount).toBe(2);

  const asset = await call("get_asset_info", { sha256: delivery.pngSha256 });
  expect(asset).toEqual({ ...source, available: true });
  const download = join(root, "source.png");
  await cli(url, "assets", "download", source.sha256, "--out", download);
  expect(await Bun.file(download).bytes()).toEqual(new Uint8Array(seedPng));
  const upload = join(root, "result.png");
  await writeFile(upload, resultPng);
  const output = assetMetadata.parse(
    await cli(url, "assets", "upload", upload, "--url", url, "--token", token),
  );
  expect(output.sha256).not.toBe(source.sha256);

  const batch = {
    boardId,
    baseRevision: before.revision,
    idempotencyKey: `result-${delivery.deliveryId}`,
    operations: [
      {
        type: "image",
        id: "result-image",
        fileId: output.sha256,
        origin: delivery.deliveryId,
        x: 150,
        y: 20,
        width: 30,
        height: 40,
      },
    ],
  };
  const applied = agentBatchResult.parse(await call("apply_board_operations", batch));
  expect(applied.accepted).toEqual(["result-image"]);
  expect(applied.revision).toBe(before.revision + 1);
  const after = boardSummary.parse(await call("get_board_summary", { boardId }));
  expect(after.elementCount).toBe(before.elementCount + 1);

  const replay = agentBatchResult.parse(await call("apply_board_operations", batch));
  expect(replay).toEqual({ ...applied, replayed: true });
  expect(boardSummary.parse(await call("get_board_summary", { boardId }))).toEqual(after);

  const results = boardElementsPage.parse(
    await call("get_board_elements", {
      boardId,
      type: "image",
      origin: delivery.deliveryId,
    }),
  );
  expect(results.total).toBe(1);
  const placed = results.elements[0];
  expect(placed).toMatchObject({ id: "result-image", fileId: output.sha256 });
  if (!placed) throw new Error("Missing result image");
  expect(originOf(placed)).toBe(delivery.deliveryId);
});

test("MCP conflicts report only affected IDs and versions", async () => {
  const { client } = await fixture();
  const { rpc } = await connect(client);
  const batch = await client.applyBoardOperations("default", {
    idempotencyKey: "seed",
    baseRevision: 0,
    operations: [
      { type: "box", id: "target" },
      { type: "box", id: "unrelated", text: "W".repeat(10_000) },
    ],
  });
  const reply = await rpc("tools/call", {
    name: "apply_board_operations",
    arguments: {
      boardId: "default",
      idempotencyKey: "conflict",
      operations: [
        { type: "update", id: "target", expectedVersion: 0, x: 100 },
        { type: "box", id: "fresh", expectedVersion: 0 },
      ],
    },
  });
  expect(reply.isError).toBe(true);
  expect(reply.content).toEqual([
    {
      type: "text",
      text: JSON.stringify({
        status: 409,
        error: "Element version changed",
        currentRevision: batch.revision,
        conflicts: [{ id: "target", version: 1 }],
        conflictCount: 1,
        hint: "Use get_board_elements to refresh the current elements.",
      }),
    },
  ]);
});

test("CLI stdio answers a recoverable bridge error and exits successfully", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { id } = (await req.json()) as { id: string };
      return id === "fail"
        ? Response.json({ error: "Unavailable" }, { status: 503 })
        : Response.json({ jsonrpc: "2.0", id, result: {} });
    },
  });
  shutdown.push(() => server.stop(true));
  const child = cliProcess(server.url.origin, ["mcp", "--stdio"], "pipe");
  shutdown.push(async () => {
    if (child.exitCode === null) child.kill();
    await child.exited;
  });
  const stdin = child.stdin;
  if (typeof stdin === "number" || stdin === undefined) throw new Error("Missing piped stdin");
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  stdin.write(`${request("ping", "fail")}\n${request("ping", "ok")}\n`);
  await stdin.end();
  const [code, output, error] = await Promise.all([child.exited, stdout, stderr]);
  expect(code).toBe(0);
  expect(error).toContain("HTTP 503 from /mcp: Unavailable");
  expect(
    output
      .trim()
      .split("\n")
      .map((line) => mcpResponse.parse(JSON.parse(line))),
  ).toEqual([
    {
      jsonrpc: "2.0",
      id: "fail",
      error: { code: -32000, message: "HTTP 503 from /mcp: Unavailable" },
    },
    { jsonrpc: "2.0", id: "ok", result: {} },
  ]);
});

test("MCP and CLI expose task metadata and reversible origin discard", async () => {
  const { client, url } = await fixture();
  const { rpc, callTool: call } = await connect(client);
  const boardId = "default";
  const { sha256: snapshotSha256 } = await client.uploadAsset(seedPng);
  const task = boardComment.parse(
    await call("add_comment", {
      boardId,
      body: "Trace",
      kind: "ai_task",
      snapshotSha256,
    }),
  );
  expect(task).toMatchObject({ status: "open", snapshotSha256 });
  const updated = boardComment.parse(
    await call("update_comment", {
      boardId,
      commentId: task.id,
      status: "working",
    }),
  );
  expect(updated).toMatchObject({ kind: "ai_task", status: "working", snapshotSha256 });
  expect(
    await rpc("tools/call", {
      name: "update_comment",
      arguments: { boardId, commentId: task.id, status: "done", resolved: false },
    }),
  ).toMatchObject({ isError: true });
  const filters = { kind: "ai_task", status: "working" } as const;
  expect(await call("list_comments", { boardId, ...filters })).toEqual({ comments: [updated] });
  expect(await client.listComments(boardId, filters)).toEqual([updated]);
  expect(
    await cli(url, "comments", "list", boardId, "--kind", "ai_task", "--status", "working"),
  ).toEqual([updated]);
  expect(await call("get_board_summary", { boardId })).toMatchObject({
    aiTasks: { open: 0, working: 1, done: 0, failed: 0 },
  });

  await client.applyBoardOperations(boardId, {
    baseRevision: 0,
    idempotencyKey: "create-tagged",
    operations: [{ type: "box", id: "shape", origin: "agent-variant" }],
  });
  const discard = { boardId, origin: "agent-variant" };
  expect(
    await rpc("tools/call", {
      name: "discard_origin",
      arguments: { ...discard, expectedRevision: 0 },
    }),
  ).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringContaining('"currentRevision":1') }],
  });
  expect(await call("discard_origin", { ...discard, expectedRevision: 1 })).toEqual({
    ...discard,
    deletedIds: ["shape"],
    revision: 2,
    changed: true,
  });
  const noop = { ...discard, deletedIds: [], revision: 2, changed: false };
  expect(await client.discardOrigin(boardId, discard.origin)).toEqual(noop);
  expect(
    await cli(url, "boards", "discard-origin", boardId, discard.origin, "--expected-revision", "2"),
  ).toEqual(noop);
});

test("MCP imports Mermaid through the same revision and origin path as REST", async () => {
  const { client } = await fixture();
  const { rpc, callTool } = await connect(client);
  const listing = await rpc("tools/list");
  expect(listing.tools).toContainEqual(
    expect.objectContaining({
      name: "import_mermaid",
      inputSchema: expect.objectContaining({
        required: expect.arrayContaining(["boardId", "source"]),
      }),
    }),
  );
  const input = {
    source: "sequenceDiagram\nAlice->>Bob: Hello",
    expectedRevision: 0,
    origin: "mcp",
    idempotencyKey: "mermaid-mcp",
  };
  const result = importMermaidResult.parse(
    await callTool("import_mermaid", { boardId: "default", ...input }),
  );
  expect(result).toMatchObject({ boardId: "default", diagramType: "sequenceDiagram", revision: 1 });
  expect(await client.importMermaid("default", input)).toEqual(result);
  expect((await client.getBoardElements("default", { origin: "mcp" })).total).toBe(
    result.createdIds.length,
  );
  expect(
    await rpc("tools/call", {
      name: "import_mermaid",
      arguments: { boardId: "default", source: "graph LR; A", expectedRevision: 0 },
    }),
  ).toMatchObject({
    isError: true,
    content: [expect.objectContaining({ text: expect.stringContaining('"status":409') })],
  });
});

test("CLI imports Mermaid from both inline source and a file", async () => {
  const { url, root, client } = await fixture();
  const run = async (args: string[]) => {
    const child = cliProcess(url, ["mermaid", "default", ...args]);
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exit !== 0) throw new Error(stderr);
    return importMermaidResult.parse(JSON.parse(stdout));
  };
  const result = await run([
    "--source",
    "graph LR; A --> B",
    "--x",
    "-30",
    "--y",
    "10",
    "--origin",
    "cli",
    "--frame-title",
    "CLI import",
  ]);
  expect(result.bounds).toMatchObject({ x: -30, y: 10 });
  const elements = await client.getBoardElements("default", { origin: "cli" });
  expect(elements.elements).toContainEqual(
    expect.objectContaining({ type: "frame", name: "CLI import" }),
  );
  const file = join(root, "diagram.mmd");
  await writeFile(file, "classDiagram\nclass Animal\nclass Dog\nAnimal <|-- Dog");
  expect(await run(["--file", file])).toMatchObject({ diagramType: "classDiagram", revision: 2 });
});

test("MCP binds agent sessions atomically and guards detach and task claims", async () => {
  const { client, url, endpoint } = await fixture();
  const { rpc, callTool: call } = await connect(client);
  const boardId = "default";
  const agent = {
    id: "worker",
    name: "Sketch worker",
    group: "Drawing",
    kind: "worker",
    ref: "room-2",
  };
  const session = await fetch(`${url}/api/session`, {
    method: "POST",
    headers: { Origin: url, "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  const cookie = session.headers.get("set-cookie")?.split(";", 1)[0];
  expect(cookie).toBeDefined();
  const rejected = await fetch(endpoint, {
    method: "POST",
    headers: { Origin: url, Cookie: cookie ?? "", "Content-Type": "application/json" },
    body: request("tools/call", "browser-attach", {
      name: "attach_agent",
      arguments: { boardId, ...agent },
    }),
  });
  expect(result(await rejected.json(), "browser-attach")).toMatchObject({
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          status: 403,
          error: "Bearer token is required for agent registration",
        }),
      },
    ],
  });
  expect(await call("list_agents", {})).toEqual({ agents: [] });
  expect(
    await rpc("tools/call", {
      name: "attach_agent",
      arguments: { boardId: "missing", ...agent },
    }),
  ).toMatchObject({ isError: true });
  expect(await client.listAgents()).toEqual([]);
  expect(await call("attach_agent", { boardId, ...agent })).toMatchObject({
    board: { id: boardId, agentId: agent.id },
    agent,
  });
  expect(await call("list_agents", {})).toMatchObject({ agents: [agent] });
  expect((await client.getBoard(boardId)).agentId).toBe(agent.id);
  expect(
    await rpc("tools/call", {
      name: "detach_agent",
      arguments: { boardId, expectedAgentId: "previous" },
    }),
  ).toMatchObject({
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          status: 409,
          error: "Board agent has changed",
          currentAgentId: agent.id,
        }),
      },
    ],
  });
  expect((await client.getBoard(boardId)).agentId).toBe(agent.id);
  expect(await call("detach_agent", { boardId, expectedAgentId: agent.id })).toMatchObject({
    board: { id: boardId, agentId: null },
  });
  expect(await call("list_agents", {})).toMatchObject({ agents: [agent] });

  const task = await client.addComment(boardId, { kind: "ai_task", body: "Trace" });
  expect(
    await call("update_comment", {
      boardId,
      commentId: task.id,
      status: "working",
      expectedStatus: "open",
    }),
  ).toMatchObject({ status: "working" });
  expect(
    await rpc("tools/call", {
      name: "update_comment",
      arguments: { boardId, commentId: task.id, status: "working", expectedStatus: "open" },
    }),
  ).toMatchObject({
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          status: 409,
          error: "Comment status has changed",
          currentStatus: "working",
        }),
      },
    ],
  });
});

test("CLI attaches, lists, detaches and deletes agent sessions through HTTP", async () => {
  const { client, url } = await fixture({
    FEEDBACK_TARGETS_JSON: JSON.stringify([{ id: "tasks", url: "https://agent.example/tasks" }]),
  });
  const boardId = "default";
  const agent = {
    id: "artist",
    name: "Artist",
    group: "Studio",
    kind: "worker",
    ref: "room-3",
    link: "https://agent.example/session",
    targetId: "tasks",
  };
  const existing = await client.upsertAgent(agent.id, { name: "First name" });
  expect(
    await cli(
      url,
      "agents",
      "attach",
      boardId,
      "--id",
      agent.id,
      "--name",
      agent.name,
      "--group",
      agent.group,
      "--kind",
      agent.kind,
      "--ref",
      agent.ref,
      "--link",
      agent.link,
      "--target-id",
      agent.targetId,
    ),
  ).toMatchObject({
    agent: { ...agent, createdAt: existing.createdAt },
    board: { agentId: agent.id },
  });
  expect(await cli(url, "agents", "list")).toMatchObject([agent]);
  const wrongDetach = cliProcess(url, [
    "agents",
    "detach",
    boardId,
    "--expected-agent-id",
    "other",
  ]);
  expect(await new Response(wrongDetach.stderr).text()).toContain(
    "HTTP 409: Board agent has changed",
  );
  expect(await wrongDetach.exited).toBe(1);
  expect(
    await cli(url, "agents", "detach", boardId, "--expected-agent-id", agent.id),
  ).toMatchObject({
    agentId: null,
  });
  expect(await cli(url, "agents", "delete", agent.id)).toEqual({ deleted: true });
  expect(await cli(url, "agents", "list")).toEqual([]);
});
