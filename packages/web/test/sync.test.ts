import { afterAll, beforeAll, expect, test } from "bun:test";
import { type BoardAgentEvent, type Element, browserBatch } from "@whiteboard/shared";
import { BoardSync } from "../src/sync";

const saved: Element[][] = [];
let revision = 0;
let activeSocket: Bun.ServerWebSocket<unknown> | undefined;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req, server) {
    if (server.upgrade(req)) return;
    return Response.json({
      id: "board",
      name: "Board",
      slug: "board",
      revision,
      elements: [],
      tombstones: [],
    });
  },
  websocket: {
    open(socket) {
      activeSocket = socket;
    },
    message(socket, data) {
      const { batchId, elements } = browserBatch.parse(JSON.parse(String(data)));
      saved.push(elements);
      revision++;
      const accepted = elements.map(({ id }) => id);
      socket.send(
        JSON.stringify({ type: "ack", batchId, revision, accepted, canonicalElements: elements }),
      );
    },
  },
});

// BoardSync resolves its WebSocket address against the page.
const page = Object.getOwnPropertyDescriptor(globalThis, "location");
beforeAll(() => {
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { href: server.url.href },
  });
});
afterAll(async () => {
  if (page) Object.defineProperty(globalThis, "location", page);
  else Reflect.deleteProperty(globalThis, "location");
  await server.stop(true);
});

function text(id: string, version: number, content: string): Element {
  return {
    id,
    type: "text",
    version,
    versionNonce: version,
    isDeleted: false,
    x: 0,
    y: 0,
    width: 10,
    height: 10,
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
    groupIds: [],
    text: content,
    originalText: content,
    fontSize: 20,
    fontFamily: 2,
    lineHeight: 1.25,
  };
}
const inline = "data:image/png;base64,AAAA";

async function open() {
  const editor = { elements: [] as readonly Element[], protectedIds: new Set<string>() };
  const errors: unknown[] = [];
  const agents: BoardAgentEvent[] = [];
  const ready = Promise.withResolvers<void>();
  const sync = new BoardSync(new URL("/api/boards/board", server.url).href, {
    read: () => ({ elements: editor.elements, protectedIds: editor.protectedIds }),
    apply(entries, changed) {
      if (changed) editor.elements = entries;
    },
    ready() {},
    connected: ready.resolve,
    status() {},
    comment() {},
    agent: (event) => agents.push(event),
    missing() {},
    connectionError: ready.reject,
    editError: (error) => errors.push(error),
  });
  void sync.start();
  await ready.promise;
  return { agents, editor, errors, sync };
}

test("a locally rejected edit stays unsaved until it is corrected, removed or discarded", async () => {
  const { editor, errors, sync } = await open();
  try {
    editor.elements = [text("valid", 1, "Saved"), text("bad", 1, inline)];
    expect(await sync.flush()).toBe(false);
    expect(sync.unsaved).toBe(true);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain("Inline Base64 data");
    expect(saved.flat().map(({ id }) => id)).toEqual(["valid"]);
    expect(editor.elements.some(({ id }) => id === "bad")).toBe(true);
    expect(await sync.flush()).toBe(false);

    const replace = (next: Element) => editor.elements.map((el) => (el.id === "bad" ? next : el));
    editor.elements = replace(text("bad", 2, "Corrected"));
    expect(await sync.flush()).toBe(true);
    expect(sync.unsaved).toBe(false);
    expect(sync.revision).toBe(revision);

    editor.elements = replace(text("bad", 3, inline));
    expect(await sync.flush()).toBe(false);
    editor.elements = replace({ id: "bad", version: 4, versionNonce: 4, isDeleted: true });
    expect(await sync.flush()).toBe(true);

    editor.elements = [...editor.elements, text("gone", 1, inline)];
    expect(await sync.flush()).toBe(false);
    editor.elements = editor.elements.filter(({ id }) => id !== "gone");
    expect(await sync.flush()).toBe(true);

    editor.elements = [...editor.elements, text("discarded", 1, inline)];
    expect(await sync.flush()).toBe(false);
  } finally {
    sync.stop();
  }
  expect(sync.unsaved).toBe(false);
});

test("flush waits for deferred remote updates on protected elements before succeeding", async () => {
  const { editor, sync } = await open();
  try {
    editor.elements = [text("box", 1, "Initial")];
    expect(await sync.flush()).toBe(true);
    editor.protectedIds.add("box");
    revision++;
    activeSocket?.send(
      JSON.stringify({ type: "delta", revision, elements: [text("box", 2, "Remote")] }),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sync.hasDeferred).toBe(true);
    expect(await sync.flush(150)).toBe(false);
    expect(editor.elements[0]).toMatchObject({ id: "box", text: "Initial" });

    editor.protectedIds.clear();
    expect(await sync.flush()).toBe(true);
    expect(sync.hasDeferred).toBe(false);
    expect(editor.elements[0]).toMatchObject({ id: "box", text: "Remote" });
  } finally {
    sync.stop();
  }
});

test("agent events arrive in order and leave the board's revision alone", async () => {
  const { agents, sync } = await open();
  try {
    const before = sync.revision;
    const agent = {
      ...{ id: "planner", name: "Planner", group: null, kind: "planner", link: null, ref: null },
      ...{ targetId: null, createdAt: 1, updatedAt: 1 },
    };
    const event = { type: "board:agent" as const, boardId: "board" };
    const sent: BoardAgentEvent[] = [
      { ...event, agentId: agent.id, agent },
      { ...event, agentId: null, agent: null },
    ];
    for (const entry of sent) activeSocket?.send(JSON.stringify(entry));
    while (agents.length < sent.length) await Bun.sleep(1);
    expect(agents).toEqual(sent);
    expect(sync.revision).toBe(before);
  } finally {
    sync.stop();
  }
});
