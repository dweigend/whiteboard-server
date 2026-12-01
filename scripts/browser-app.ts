import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Page, chromium } from "playwright";
import { startServer } from "../packages/server/src/server";
import {
  agentBatchResult,
  boardComment,
  boardMetadata,
  feedbackDelivery,
  feedbackEnvelope,
  project,
  scene,
  sendFeedback,
} from "../packages/shared/src";
import { WhiteboardClient } from "../packages/shared/src/client";
import { mcpResponse, type mcpTools } from "../packages/shared/src/mcp";

const token = "browser-fixture";
const shots = process.env.BROWSER_SCREENSHOTS;
const directory = await mkdtemp(join(tmpdir(), "whiteboard-app-"));

type Delivery = { type: string; envelope: string; png?: Uint8Array };
const received: Delivery[] = [];
let receiverStatus = 200;
const receiver = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const type = req.headers.get("content-type") ?? "";
    if (type.startsWith("multipart/form-data")) {
      const form = await req.formData();
      const file = form.get("screenshot");
      received.push({
        type: "multipart",
        envelope: String(form.get("envelope")),
        png: file instanceof Blob ? new Uint8Array(await file.arrayBuffer()) : undefined,
      });
    } else {
      received.push({ type: "json", envelope: await req.text() });
    }
    return new Response(null, { status: receiverStatus });
  },
});
const secret = "receiver-secret";
const server = startServer({
  DATA_DIR: directory,
  PORT: "0",
  AUTH_MODE: "token",
  WHITEBOARD_API_TOKEN: token,
  FEEDBACK_TARGETS_JSON: JSON.stringify([
    { id: "coding-agent", name: "Coding agent", url: receiver.url.href, secret },
    { id: "triage", name: "Triage automation", url: receiver.url.href, format: "json" },
  ]),
});
const origin = server.url.origin;

async function get(path: string): Promise<unknown> {
  const response = await fetch(origin + path, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200, path);
  return response.json();
}
const snapshot = async (id: string) => scene.parse(await get(`/api/boards/${id}`));
const commentsOf = async (id: string) =>
  boardComment.array().parse(await get(`/api/boards/${id}/comments`));
const deliveriesOf = async (id: string) =>
  feedbackDelivery.array().parse(await get(`/api/boards/${id}/feedback`));

/** Connects like an external agent: over HTTP MCP, with nothing but the URL and the token. */
async function connectAgent() {
  const client = new WhiteboardClient({ url: origin, token });
  const protocolVersion = "2025-11-25";
  let id = 0;
  async function rpc(method: string, params: Record<string, unknown>, version?: string) {
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params });
    const response = await client.postMcp(body, version);
    assert.equal(response.status, 200, method);
    const reply = mcpResponse.parse(await response.json());
    assert.ok("result" in reply, JSON.stringify(reply));
    return reply.result;
  }
  await rpc("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "drawing-agent", version: "1.0.0" },
  });
  const initialized = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal((await client.postMcp(initialized, protocolVersion)).status, 202);
  return async (name: keyof typeof mcpTools, args: Record<string, unknown>) => {
    const result = await rpc("tools/call", { name, arguments: args }, protocolVersion);
    assert.ok(!result.isError, JSON.stringify(result));
    return result.structuredContent;
  };
}

async function until<T>(check: () => T | Promise<T>, description: string, timeout = 10_000) {
  const cutoff = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await Bun.sleep(25);
  } while (Date.now() < cutoff);
  throw new Error(`Timed out: ${description}`);
}

async function screenshot(page: Page, name: string) {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  // Let transitions finish and move the pointer away from hover states.
  await page.mouse.move(720, 899);
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

const connected = (page: Page) =>
  until(
    async () => (await page.locator(".status").textContent()) === "Connected",
    "board connected",
  );
const boardOf = (page: Page) => new URL(page.url()).pathname.split("/").at(-1) ?? "";
const sidebar = (page: Page) => page.getByRole("navigation", { name: "Boards" });
const comments = (page: Page) => page.getByRole("complementary", { name: "Comments" });
const dialog = (page: Page, name: string | RegExp) => page.getByRole("dialog", { name });

async function createBoard(page: Page, name: string, projectName: string, target?: string) {
  await sidebar(page)
    .getByRole("button", { name: `Actions for project ${projectName}` })
    .click();
  await page.getByRole("button", { name: "New board…" }).locator("visible=true").click();
  const form = dialog(page, "New board");
  await form.getByLabel("Name").fill(name);
  await form.getByLabel("Description").fill(`Reference for ${name.toLowerCase()}`);
  if (target) await form.getByLabel("Default agent target").selectOption({ label: target });
  const before = page.url();
  await form.getByRole("button", { name: "Create board" }).click();
  await form.waitFor({ state: "hidden" });
  await until(() => page.url() !== before, `navigation to ${name}`);
  await page.getByRole("heading", { level: 1, name }).waitFor();
  await connected(page);
  return boardOf(page);
}

async function boardAction(page: Page, board: string, action: string) {
  await sidebar(page)
    .getByRole("button", { name: `Actions for board ${board}` })
    .click();
  await page.getByRole("button", { name: action, exact: true }).locator("visible=true").click();
}

async function draw(page: Page, dx = 0) {
  const canvas = await page.locator(".excalidraw canvas.interactive").boundingBox();
  assert.ok(canvas);
  const x = canvas.x + canvas.width / 2 + dx;
  const y = canvas.y + canvas.height / 2;
  await page.locator(".excalidraw").focus();
  await page.keyboard.press("r");
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 120, y + 80, { steps: 6 });
  await page.mouse.up();
}

/** Pastes text at the middle of the board, like Ctrl+V with that text in the clipboard. */
async function paste(page: Page, text: string) {
  const canvas = await page.locator(".excalidraw canvas.interactive").boundingBox();
  assert.ok(canvas);
  await page.locator(".excalidraw").focus();
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
  await page.evaluate((value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", value);
    document.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true }));
  }, text);
}

/** Holds the next matching POST until `release` is called. */
async function holdPost(page: Page, path: string) {
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  let first = true;
  const url = `**${path}`;
  await page.route(url, async (route) => {
    if (first && route.request().method() === "POST") {
      first = false;
      reached.resolve();
      await gate.promise;
    }
    await route.continue();
  });
  return {
    reached: reached.promise,
    release: () => gate.resolve(),
    stop: () => page.unroute(url),
  };
}

/** Clicks a labelled shape on a board that was just opened and fitted at 100%. */
async function selectShape(page: Page, boardId: string, label: string) {
  const { elements } = await snapshot(boardId);
  const text = elements.find((el) => el.type === "text" && el.text === label);
  const shape = elements.find((el) => el.id === text?.containerId);
  assert.ok(shape, `shape labelled ${label}`);
  const bounds = {
    left: Number.POSITIVE_INFINITY,
    top: Number.POSITIVE_INFINITY,
    right: Number.NEGATIVE_INFINITY,
    bottom: Number.NEGATIVE_INFINITY,
  };
  for (const el of elements) {
    const xs = el.points?.map(([x]) => x) ?? [0, el.width ?? 0];
    const ys = el.points?.map(([, y]) => y) ?? [0, el.height ?? 0];
    bounds.left = Math.min(bounds.left, (el.x ?? 0) + Math.min(...xs));
    bounds.right = Math.max(bounds.right, (el.x ?? 0) + Math.max(...xs));
    bounds.top = Math.min(bounds.top, (el.y ?? 0) + Math.min(...ys));
    bounds.bottom = Math.max(bounds.bottom, (el.y ?? 0) + Math.max(...ys));
  }
  const canvas = await page.locator(".excalidraw canvas.interactive").boundingBox();
  assert.ok(canvas);
  await page.locator(".excalidraw").focus();
  await page.keyboard.press("Escape");
  await page.keyboard.press("v");
  // Click beside the label, near the left edge, because a label click can start text editing.
  await page.mouse.click(
    canvas.x + canvas.width / 2 + (shape.x ?? 0) + 10 - (bounds.left + bounds.right) / 2,
    canvas.y +
      canvas.height / 2 +
      (shape.y ?? 0) +
      (shape.height ?? 0) / 2 -
      (bounds.top + bounds.bottom) / 2,
  );
  return shape.id;
}

const diagram = `flowchart LR
  Web[Web app] -->|WebSocket| API[Board API]
  Agent[Coding agent] -->|REST| API
  API --> DB[SQLite]
  API --> Files[Asset store]
  style Web fill:#e3e2fe,stroke:#6965db,color:#1b1b1f
  style Agent fill:#fff3bf,stroke:#c98500,color:#1b1b1f
  style API fill:#d3f9d8,stroke:#2b8a3e,color:#1b1b1f
  style DB fill:#e7f5ff,stroke:#1971c2,color:#1b1b1f
  style Files fill:#e7f5ff,stroke:#1971c2,color:#1b1b1f`;

const checkoutDiagram = `flowchart LR
  Cart --> Payment --> Receipt
  style Cart fill:#e7f5ff,stroke:#1971c2,color:#1b1b1f
  style Payment fill:#e3e2fe,stroke:#6965db,color:#1b1b1f
  style Receipt fill:#d3f9d8,stroke:#2b8a3e,color:#1b1b1f`;

try {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    context.setDefaultTimeout(10_000);
    const signIn = await context.request.post(`${origin}/api/session`, {
      headers: { Origin: origin },
      data: { token },
    });
    assert.equal(signIn.status(), 204);

    const problems: string[] = [];
    const external = new Set<string>();
    function watch(page: Page) {
      page.on("pageerror", (error) => problems.push(error.message));
      page.on("console", (entry) => {
        const text = entry.text();
        if (entry.type() === "error" && !/status of (?:404|409|502)/.test(text))
          problems.push(text);
      });
      page.on("request", (request) => {
        const { protocol, origin: source } = new URL(request.url());
        if (/^https?:$/.test(protocol) && source !== origin) external.add(request.url());
      });
      page.on("websocket", (socket) => {
        const check = ({ payload }: { payload: string | Buffer }) => {
          if (/;base64,/.test(String(payload))) problems.push("Base64 data in a WebSocket frame");
        };
        socket.on("framesent", check);
        socket.on("framereceived", check);
      });
    }

    const page = await context.newPage();
    watch(page);
    let holdEdits = false;
    const held: (() => void)[] = [];
    await page.routeWebSocket("**/ws?*", (client) => {
      const upstream = client.connectToServer();
      client.onMessage((wire) => {
        if (holdEdits) held.push(() => upstream.send(wire));
        else upstream.send(wire);
      });
    });
    await page.goto(origin);
    await connected(page);

    // Projects and boards
    await page.getByRole("button", { name: "Show boards" }).click();
    await sidebar(page).getByRole("button", { name: "New project" }).click();
    const newProject = dialog(page, "New project");
    await newProject.getByLabel("Name").fill("Studio");
    await newProject.getByRole("button", { name: "Create project" }).click();
    await newProject.waitFor({ state: "hidden" });
    await sidebar(page).getByRole("button", { name: "Actions for project Studio" }).click();
    await page.getByRole("button", { name: "New subproject…" }).locator("visible=true").click();
    await newProject.getByLabel("Name").fill("Drawing engine");
    await newProject.getByRole("button", { name: "Create project" }).click();
    await newProject.waitFor({ state: "hidden" });
    const projects = project.array().parse(await get("/api/projects"));
    const studio = projects.find(({ name }) => name === "Studio");
    const engine = projects.find(({ name }) => name === "Drawing engine");
    assert.ok(studio && engine);
    assert.equal(engine.parentId, studio.id);

    const moodboard = await createBoard(page, "Moodboard", "Studio");
    const mockups = await createBoard(page, "Settings mockup", "Studio");
    const architecture = await createBoard(
      page,
      "Sync architecture",
      "Drawing engine",
      "Coding agent",
    );
    const boards = async () =>
      boardMetadata.array().parse(await get("/api/boards?includeArchived=true"));
    const saved = (await boards()).find(({ id }) => id === architecture);
    assert.equal(saved?.projectId, engine.id);
    assert.equal(saved?.feedbackTargetId, "coding-agent");

    const link = (name: string) => sidebar(page).getByRole("link", { name });
    const search = sidebar(page).getByLabel("Search boards");
    await search.fill("moodbo");
    await link("Sync architecture").waitFor({ state: "hidden" });
    assert.ok(await link("Moodboard").isVisible());
    await search.fill("no such board");
    await sidebar(page).getByText("No boards match “no such board”.").waitFor();
    await sidebar(page).getByRole("button", { name: "Clear search" }).click();
    await link("Sync architecture").waitFor();

    await boardAction(page, "Settings mockup", "Archive");
    await link("Settings mockup").waitFor({ state: "hidden" });
    await sidebar(page).getByLabel("Show archived").check();
    await sidebar(page).getByRole("link", { name: "Settings mockup Archived" }).waitFor();
    await boardAction(page, "Settings mockup", "Restore");
    await sidebar(page).getByText("Archived", { exact: true }).waitFor({ state: "hidden" });
    await sidebar(page).getByLabel("Show archived").uncheck();
    await boardAction(page, "Settings mockup", "Board settings…");
    const settings = dialog(page, "Board settings");
    await settings.getByLabel("Name").fill("Settings screen");
    await settings.getByRole("button", { name: "Save" }).click();
    await link("Settings screen").waitFor();

    // A switch saves pending edits and resets the editor
    await link("Moodboard").click();
    await page.getByRole("heading", { level: 1, name: "Moodboard" }).waitFor();
    assert.equal(boardOf(page), moodboard);
    await connected(page);
    await draw(page);
    await link("Settings screen").click();
    await page.getByRole("heading", { level: 1, name: "Settings screen" }).waitFor();
    assert.equal((await snapshot(moodboard)).elements.length, 1, "edit saved before the switch");
    await connected(page);
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Control+z");
    assert.equal((await snapshot(mockups)).elements.length, 0, "boards do not share state");
    await page.goBack();
    await page.getByRole("heading", { level: 1, name: "Moodboard" }).waitFor();
    await connected(page);
    await page.goForward();
    await page.getByRole("heading", { level: 1, name: "Settings screen" }).waitFor();
    await connected(page);

    // Unsaved edits block the switch until the operator decides
    holdEdits = true;
    await draw(page);
    const unsaved = dialog(page, "Leave without saving?");
    await link("Moodboard").click();
    await unsaved.getByRole("button", { name: "Stay on this board" }).click();
    assert.equal(boardOf(page), mockups);
    await page.evaluate(() => history.back());
    await unsaved.getByRole("button", { name: "Stay on this board" }).click();
    await until(() => boardOf(page) === mockups, "Back keeps the open board in the URL");
    assert.ok(await page.getByRole("heading", { level: 1, name: "Settings screen" }).isVisible());
    holdEdits = false;
    for (const forward of held.splice(0)) forward();
    await connected(page);
    assert.equal((await snapshot(mockups)).elements.length, 1, "held edit was kept and saved");
    holdEdits = true;
    await draw(page, -300);
    await link("Moodboard").click();
    await unsaved.getByRole("button", { name: "Discard and leave" }).click();
    await page.getByRole("heading", { level: 1, name: "Moodboard" }).waitFor();
    holdEdits = false;
    held.length = 0;
    await connected(page);
    assert.equal((await snapshot(mockups)).elements.length, 1, "discarded edit was not saved");

    // An edit that fails local validation also counts as unsaved
    const rejectedEdit = page.getByRole("alert").getByText("Inline Base64 data");
    await paste(page, "data:image/png;base64,AAAA");
    await rejectedEdit.waitFor();
    await link("Settings screen").click();
    await unsaved.getByRole("button", { name: "Stay on this board" }).click();
    assert.equal(boardOf(page), moodboard);
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Control+z");
    await link("Settings screen").click();
    await page.getByRole("heading", { level: 1, name: "Settings screen" }).waitFor();
    await connected(page);
    await paste(page, "data:image/png;base64,AAAA");
    await rejectedEdit.waitFor();
    await link("Moodboard").click();
    await unsaved.getByRole("button", { name: "Discard and leave" }).click();
    await page.getByRole("heading", { level: 1, name: "Moodboard" }).waitFor();
    await connected(page);
    for (const id of [moodboard, mockups]) {
      assert.equal((await snapshot(id)).elements.length, 1, "rejected edit was not saved");
    }

    // Excalidraw's own Mermaid menu and paste never add an image that can't be saved
    const pie = 'pie title Time\n  "Drawing" : 70\n  "Talking" : 30';
    const scratch = await createBoard(page, "Mermaid paste", "Studio");
    await paste(page, pie);
    const pasted = await until(async () => {
      const { elements } = await snapshot(scratch);
      return elements.length ? elements : undefined;
    }, "pasted Mermaid code reached the server");
    const onlyText = (elements: { type: string }[]) =>
      assert.ok(
        elements.every(({ type }) => type === "text"),
        "Mermaid code stays text",
      );
    onlyText(pasted);
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Escape");
    await page.getByTitle("More tools").click();
    await page.getByText("Mermaid to Excalidraw", { exact: true }).click();
    const upstream = page.locator(".ttd-dialog");
    await upstream.locator("textarea").fill(pie);
    await upstream.getByText("Use the Mermaid button above the board instead.").waitFor();
    await upstream.getByRole("button", { name: "Insert" }).click();
    await page.waitForTimeout(500);
    if (await upstream.isVisible()) await page.keyboard.press("Escape");
    await upstream.waitFor({ state: "hidden" });
    await connected(page);
    assert.equal(await page.locator(".message").count(), 0, "no edit was rejected");
    onlyText((await snapshot(scratch)).elements);
    // A local image that can't be saved would open the unsaved changes dialog here.
    await link("Moodboard").click();
    await page.getByRole("heading", { level: 1, name: "Moodboard" }).waitFor();
    await boardAction(page, "Mermaid paste", "Delete…");
    await dialog(page, "Delete “Mermaid paste”?")
      .getByRole("button", { name: "Delete board" })
      .click();
    await link("Mermaid paste").waitFor({ state: "hidden" });

    // Mermaid import, live in a second tab
    await link("Sync architecture").click();
    await page.getByRole("heading", { level: 1, name: "Sync architecture" }).waitFor();
    await connected(page);
    const other = await context.newPage();
    watch(other);
    await other.goto(`${origin}/boards/${architecture}`);
    await connected(other);
    const loads: string[] = [];
    other.on("framenavigated", (frame) => loads.push(frame.url()));

    const importButton = page.getByRole("button", { name: "Import Mermaid diagram" });
    await importButton.click();
    const mermaid = dialog(page, "Import Mermaid diagram");
    const code = mermaid.getByLabel("Mermaid code");
    const insert = mermaid.getByRole("button", { name: "Insert diagram" });
    await code.fill("flowchart LR\n  A[Open --> B");
    await mermaid.getByRole("alert").getByText("This diagram can't be read").waitFor();
    await screenshot(page, "extra-mermaid-error");
    assert.ok(await insert.isDisabled());
    await code.fill(diagram);
    await mermaid.getByRole("alert").waitFor({ state: "hidden" });
    await mermaid.locator(".mermaid-canvas canvas").waitFor();
    await until(() => insert.isEnabled(), "valid Mermaid code can be inserted");
    await code.press("Control+Home");
    await screenshot(page, "04-desktop-mermaid");
    await insert.click();
    await mermaid.waitFor({ state: "hidden" });
    const labels = ["Web app", "Board API", "Coding agent", "SQLite", "Asset store"];
    const stored = await until(async () => {
      const { elements } = await snapshot(architecture);
      const text = new Set(elements.map((el) => el.text));
      return labels.every((label) => text.has(label)) ? elements : undefined;
    }, "Mermaid elements reached the server");
    assert.equal(stored.filter(({ type }) => type === "arrow").length, 4);
    // The default is the fill of the "Board API" shape.
    const painted = (target: Page, color = 0xd3f9d8) =>
      target.locator(".excalidraw canvas.static").evaluate((el, rgb) => {
        if (!(el instanceof HTMLCanvasElement)) return false;
        const data = el.getContext("2d")?.getImageData(0, 0, el.width, el.height).data;
        if (!data) return false;
        for (let i = 0; i < data.length; i += 4) {
          const [red = 0, green = 0, blue = 0] = data.subarray(i, i + 3);
          if (((red << 16) | (green << 8) | blue) === rgb) return true;
        }
        return false;
      }, color);
    await until(() => painted(page), "diagram painted in the importing tab");
    await connected(page);
    await other
      .getByRole("button", { name: "Scroll back to content" })
      .click({ timeout: 1500 })
      .catch(() => {});
    await until(() => painted(other), "diagram painted live in the second tab");
    assert.deepEqual(loads, []);

    // Diagram types without native shapes become a stored image, never inline data
    await page.getByRole("link", { name: "Moodboard" }).click();
    await page.getByRole("heading", { level: 1, name: "Moodboard" }).waitFor();
    await connected(page);
    await importButton.click();
    await code.fill(pie);
    await mermaid.getByText("This diagram type is inserted as a single image.").waitFor();
    await insert.click();
    await mermaid.waitFor({ state: "hidden" });
    const image = await until(
      async () => (await snapshot(moodboard)).elements.find(({ type }) => type === "image"),
      "image diagram reached the server",
    );
    assert.ok(image.fileId);
    const asset = await context.request.get(`${origin}/api/assets/${image.fileId}`);
    assert.equal(asset.headers()["content-type"], "image/svg+xml");
    await connected(page);
    await screenshot(page, "extra-mermaid-image");

    // Comments
    await page.getByRole("link", { name: "Sync architecture" }).click();
    await page.getByRole("heading", { level: 1, name: "Sync architecture" }).waitFor();
    await connected(page);
    await screenshot(page, "01-desktop-workspace");
    await page.getByRole("button", { name: "Hide boards" }).click();
    await page.reload();
    await connected(page);
    await page.getByRole("button", { name: "Comments, 0 open" }).click();
    await comments(page).getByText("No comments yet.").waitFor();
    await other.getByRole("button", { name: "Comments, 0 open" }).click();

    await page.getByRole("button", { name: "Close comments" }).click();
    await page.waitForTimeout(200);
    const databaseId = await selectShape(page, architecture, "SQLite");
    await page.getByRole("button", { name: "Comments, 0 open" }).click();
    await comments(page).getByText("On Rectangle “SQLite”").waitFor();
    await comments(page).getByLabel("New comment").fill("Is WAL mode on for the online backup?");
    await comments(page).getByRole("button", { name: "Comment", exact: true }).click();
    const firstThread = (target: Page) =>
      comments(target).getByRole("listitem", { name: "Comment 1", exact: true });
    await firstThread(page).getByRole("button", { name: "Rectangle “SQLite”" }).waitFor();
    const [root] = await commentsOf(architecture);
    assert.equal(root?.anchor.type === "element" && root.anchor.elementId, databaseId);

    await firstThread(other).getByText("Is WAL mode on for the online backup?").waitFor();
    await other.getByRole("button", { name: "Comments, 1 open" }).waitFor();
    await firstThread(other).getByRole("button", { name: "Reply" }).click();
    await firstThread(other).getByLabel("Reply to comment 1").fill("Yes. VACUUM INTO copies it.");
    await firstThread(other).getByRole("button", { name: "Reply" }).click();
    await firstThread(page).getByText("Yes. VACUUM INTO copies it.").waitFor();

    await firstThread(other).getByRole("button", { name: "Resolve" }).click();
    await page.getByRole("button", { name: "Comments, 0 open" }).waitFor();
    await comments(page).getByText("Every comment is resolved.").waitFor();
    assert.ok((await commentsOf(architecture)).every(({ resolved }) => resolved));
    await comments(page)
      .getByRole("radio", { name: /^Resolved/ })
      .click();
    await firstThread(page).getByRole("button", { name: "Reopen" }).click();
    await other.getByRole("button", { name: "Comments, 1 open" }).waitFor();

    await comments(page)
      .getByRole("radio", { name: /^Board/ })
      .click();
    const newComment = comments(page).getByLabel("New comment");
    const addComment = comments(page).getByRole("button", { name: "Comment", exact: true });
    const slowComment = await holdPost(page, `/api/boards/${architecture}/comments`);
    await newComment.fill("Use this board as the sync reference.");
    await addComment.click();
    await slowComment.reached;
    await newComment.fill("Add the retry");
    slowComment.release();
    await page.getByRole("button", { name: "Comments, 2 open" }).waitFor();
    await until(() => addComment.isEnabled(), "comment request finished");
    await slowComment.stop();
    assert.equal(await newComment.inputValue(), "Add the retry", "new text survives the request");
    await comments(page)
      .getByRole("radio", { name: /^Point/ })
      .click();
    await page.getByText("Select a point on the board").waitFor();
    await page.keyboard.press("Escape");
    await page.getByText("Select a point on the board").waitFor({ state: "hidden" });
    await comments(page)
      .getByRole("radio", { name: /^Point/ })
      .click();
    await page.locator(".point-picker").click({ position: { x: 300, y: 640 } });
    await comments(page).getByText("On the selected point").waitFor();
    await comments(page).getByLabel("New comment").fill("Add the retry queue here.");
    await comments(page).getByRole("button", { name: "Comment", exact: true }).click();
    await other.getByRole("button", { name: "Comments, 3 open" }).waitFor();
    assert.deepEqual(
      (await commentsOf(architecture)).map(({ anchor }) => anchor.type),
      ["element", "element", "board", "point"],
    );
    const pointThread = comments(page).getByRole("listitem", { name: "Comment 3", exact: true });
    await pointThread.getByRole("button", { name: "Resolve" }).click();
    await other.getByRole("button", { name: "Comments, 2 open" }).waitFor();

    await comments(page).getByRole("radio", { name: /^All/ }).click();
    await firstThread(page).getByRole("button", { name: "Rectangle “SQLite”" }).click();
    const pin = page.getByRole("button", { name: "Show comment 1" });
    assert.equal(await pin.getAttribute("aria-pressed"), "true");
    await screenshot(page, "02-desktop-comments");

    // Deletion in one tab marks the thread in both
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Delete");
    for (const target of [page, other]) {
      await firstThread(target).getByText("Element deleted").waitFor();
    }
    assert.ok((await commentsOf(architecture))[0]?.orphaned);
    await firstThread(page).getByRole("button", { name: "Last known position" }).click();
    await screenshot(page, "extra-comments-orphaned");
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Control+z");
    await until(
      async () => (await snapshot(architecture)).elements.some(({ id }) => id === databaseId),
      "undo restored the commented element",
    );
    for (const target of [page, other]) {
      await firstThread(target).getByText("Element deleted").waitFor({ state: "hidden" });
      await firstThread(target).getByRole("button", { name: "Rectangle “SQLite”" }).waitFor();
    }
    assert.ok((await commentsOf(architecture)).every(({ orphaned }) => !orphaned));
    await pointThread.getByRole("button", { name: "Delete comment by Operator" }).click();
    await pointThread.getByRole("button", { name: "Delete", exact: true }).click();
    await pointThread.waitFor({ state: "hidden" });
    await until(
      async () => (await commentsOf(architecture)).length === 3,
      "comment deleted on the server",
    );
    await other
      .getByRole("listitem", { name: "Comment 3", exact: true })
      .waitFor({ state: "hidden" });
    assert.deepEqual(loads, [], "the second tab was never reloaded");

    // Send to agent
    await connected(page);
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Shift+1");
    await page.getByRole("button", { name: "Send to agent" }).first().click();
    const panel = page.getByRole("complementary", { name: "Send to agent" });
    await panel.getByText("Nothing sent yet.").waitFor();
    assert.equal(await panel.getByLabel("Target").inputValue(), "coding-agent");
    await panel.getByRole("radio", { name: /^Selection/ }).click();
    await panel.getByLabel("Note").fill("Add a retry queue between the API and SQLite.");
    const send = panel.getByRole("button", { name: "Send to agent", exact: true });
    // Playwright can't read a request body that holds a file, so record it before it is sent.
    const payloads: string[] = [];
    await page.exposeFunction("recordPayload", (payload: string) => payloads.push(payload));
    await page.evaluate(() => {
      const { fetch } = window;
      window.fetch = Object.assign((...args: Parameters<typeof fetch>) => {
        const body = args[1]?.body;
        if (body instanceof FormData) {
          (window as unknown as { recordPayload(payload: string): void }).recordPayload(
            String(body.get("payload")),
          );
        }
        return fetch(...args);
      }, fetch);
    });
    const feedbackPayload = (index: number) =>
      sendFeedback.parse(JSON.parse(payloads[index] ?? ""));
    await send.click();
    await panel.getByText("Delivered to Coding agent.").waitFor();
    const [delivered] = received;
    assert.ok(delivered?.png);
    assert.equal(delivered.type, "multipart");
    assert.deepEqual([...delivered.png.slice(0, 4)], [137, 80, 78, 71]);
    const envelope = feedbackEnvelope.parse(JSON.parse(delivered.envelope));
    const hash = new Bun.CryptoHasher("sha256").update(delivered.png).digest("hex");
    const current = await snapshot(architecture);
    assert.equal(envelope.pngSha256, hash);
    assert.equal(envelope.note, "Add a retry queue between the API and SQLite.");
    assert.equal(envelope.boardRevision, current.revision);
    assert.equal(envelope.comments.length, 2);
    assert.ok(envelope.selectedIds.includes(databaseId));
    assert.equal(envelope.screenshotScope, "selection");
    assert.equal(envelope.selectionBounds?.padding, 24);
    const deliveredPng = Buffer.from(delivered.png);
    assert.deepEqual(
      [envelope.selectionBounds.pixelWidth, envelope.selectionBounds.pixelHeight],
      [deliveredPng.readUInt32BE(16), deliveredPng.readUInt32BE(20)],
    );
    const selectionPayload = feedbackPayload(0);
    assert.equal(selectionPayload.screenshotScope, "selection");
    assert.equal(selectionPayload.padding, 24);
    assert.equal(
      await panel.locator(".included dd").last().textContent(),
      String(envelope.boardRevision),
    );
    assert.equal(await panel.getByLabel("Note").inputValue(), "");

    receiverStatus = 503;
    await panel.getByRole("radio", { name: /^Board/ }).click();
    await panel.getByLabel("Note").fill("Check the arrow labels, please.");
    await send.click();
    await panel.getByText("Delivery failed.").waitFor();
    const boardPayload = feedbackPayload(1);
    assert.equal(boardPayload.screenshotScope, "board");
    assert.deepEqual(
      [boardPayload.pixelWidth, boardPayload.pixelHeight, boardPayload.padding],
      [undefined, undefined, undefined],
    );
    const boardShot = feedbackEnvelope.parse(JSON.parse(received[1]?.envelope ?? ""));
    assert.equal(boardShot.screenshotScope, "board");
    assert.ok(boardShot.pngSha256 && boardShot.selectionBounds, "a selection still has bounds");
    assert.deepEqual(
      [
        boardShot.selectionBounds.pixelWidth,
        boardShot.selectionBounds.pixelHeight,
        boardShot.selectionBounds.padding,
      ],
      [undefined, undefined, undefined],
      "the board screenshot doesn't describe the selection",
    );
    const failed = panel.locator('.delivery[data-status="failed"]');
    await failed.getByText("Feedback target returned HTTP 503").waitFor();
    assert.equal((await deliveriesOf(architecture))[0]?.status, "failed");
    await screenshot(page, "03-desktop-feedback");
    receiverStatus = 200;
    await failed.getByRole("button", { name: "Retry" }).click();
    await panel.getByText("2 attempts").waitFor();
    await failed.waitFor({ state: "hidden" });
    await panel.getByText("Delivered to Coding agent.").waitFor();
    assert.equal(received.length, 3);
    assert.equal(received[1]?.envelope, received[2]?.envelope, "retry sends the same message");
    assert.ok(received[2]?.png);
    const deliveries = await deliveriesOf(architecture);
    assert.deepEqual(
      deliveries.map(({ status, attempts }) => [status, attempts]),
      [
        ["delivered", 2],
        ["delivered", 1],
      ],
    );

    await panel.getByLabel("Target").selectOption({ label: "Triage automation" });
    await panel.getByRole("radio", { name: /^None/ }).click();
    await panel.getByLabel("Note").fill("No screenshot needed.");
    await send.click();
    await panel.getByText("Delivered to Triage automation.").waitFor();
    assert.equal(received[3]?.type, "json");
    assert.equal(feedbackEnvelope.parse(JSON.parse(received[3].envelope)).screenshotScope, "none");

    // The screenshot and the revision always belong together
    const feedbackPath = `/api/boards/${architecture}/feedback`;
    const statuses: number[] = [];
    page.on("response", (response) => {
      if (response.request().method() === "POST" && response.url().endsWith(feedbackPath)) {
        statuses.push(response.status());
      }
    });
    const note = panel.getByLabel("Note");
    const before = await snapshot(architecture);
    const slowFeedback = await holdPost(page, feedbackPath);
    await panel.getByLabel("Target").selectOption("coding-agent");
    await panel.getByRole("radio", { name: /^Board/ }).click();
    await note.fill("Sent while another tab draws.");
    await send.click();
    await slowFeedback.reached;
    await note.fill("My next message");
    await draw(other, -100);
    await until(
      async () => (await snapshot(architecture)).elements.length > before.elements.length,
      "the other tab changed the board",
    );
    await connected(other);
    slowFeedback.release();
    await panel.getByText("Delivered to Coding agent.").waitFor();
    await until(() => send.isEnabled(), "feedback request finished");
    await slowFeedback.stop();
    assert.deepEqual(statuses.splice(0), [409, 200], "a conflict is captured again once");
    assert.equal(received.length, 5);
    const retaken = feedbackEnvelope.parse(JSON.parse(received[4]?.envelope ?? ""));
    const retakenPng = received[4]?.png;
    assert.ok(retakenPng);
    assert.equal(retaken.note, "Sent while another tab draws.");
    assert.ok(retaken.boardRevision > before.revision);
    assert.equal(retaken.boardRevision, (await snapshot(architecture)).revision);
    assert.equal(
      retaken.pngSha256,
      new Bun.CryptoHasher("sha256").update(retakenPng).digest("hex"),
    );
    assert.equal(await note.inputValue(), "My next message", "new text survives the request");

    await page.route(`**${feedbackPath}`, (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 409, json: { error: "Board revision has changed" } })
        : route.continue(),
    );
    await send.click();
    await panel.getByRole("alert").getByText("The board changed while").waitFor();
    await page.unroute(`**${feedbackPath}`);
    assert.deepEqual(statuses.splice(0), [409, 409], "a second conflict is reported");
    assert.equal(received.length, 5);
    assert.equal(await note.inputValue(), "My next message", "unsent text is kept");
    await note.fill("");
    await other.locator(".excalidraw").focus();
    await other.keyboard.press("Control+z");
    await until(
      async () => (await snapshot(architecture)).elements.length === before.elements.length,
      "the other tab undid its drawing",
    );
    const html = await page.content();
    assert.ok(!html.includes(secret) && !html.includes(receiver.url.host));

    // Agent chat only offers JSON targets, even if the board's default is a multipart one
    await page.getByRole("button", { name: "Agent chat", exact: true }).click();
    const chat = page.getByRole("complementary", { name: "Agent chat" });
    const chatTarget = chat.getByLabel("Target");
    assert.equal(await chatTarget.inputValue(), "triage");
    assert.deepEqual(await chatTarget.locator("option:enabled").allTextContents(), [
      "Triage automation",
    ]);
    await page.getByRole("button", { name: "Close agent chat" }).click();
    const multipartOnly = await context.newPage();
    watch(multipartOnly);
    await multipartOnly.route("**/api/feedback-targets", (route) =>
      route.fulfill({
        json: [{ id: "coding-agent", name: "Coding agent", format: "multipart" }],
      }),
    );
    await multipartOnly.goto(`${origin}/boards/${architecture}`);
    await connected(multipartOnly);
    await multipartOnly.getByRole("button", { name: "Agent chat", exact: true }).click();
    const noJson = multipartOnly.getByRole("complementary", { name: "Agent chat" });
    await noJson.getByText("Agent chat needs a JSON target").waitFor();
    assert.equal(await noJson.getByRole("button", { name: "Send", exact: true }).count(), 0);
    assert.equal(await noJson.getByLabel("Message to the agent").count(), 0);
    await screenshot(multipartOnly, "extra-chat-no-json-target");
    await multipartOnly.close();

    // Agent chat: the prompt goes out as a JSON webhook, and an agent answers over MCP
    await page.getByRole("button", { name: "Show boards" }).click();
    const checkout = await createBoard(
      page,
      "Checkout flow",
      "Drawing engine",
      "Triage automation",
    );
    await page.getByRole("button", { name: "Hide boards" }).click();
    await importButton.click();
    await code.fill(checkoutDiagram);
    await insert.click();
    await mermaid.waitFor({ state: "hidden" });
    await until(
      async () => (await snapshot(checkout)).elements.some(({ text }) => text === "Payment"),
      "checkout diagram reached the server",
    );
    await connected(page);
    await page.reload();
    await connected(page);
    await page.waitForTimeout(200);
    const paymentId = await selectShape(page, checkout, "Payment");

    const pageLoads: string[] = [];
    page.on("framenavigated", (frame) => pageLoads.push(frame.url()));
    const chatRequests: { path: string; type: string | undefined }[] = [];
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      const { pathname } = new URL(request.url());
      chatRequests.push({ path: pathname, type: request.headers()["content-type"] });
    });
    const checkoutPath = `/api/boards/${checkout}`;

    await page.getByRole("button", { name: "Agent chat", exact: true }).click();
    await chat.getByText("Ask the agent to change this board.").waitFor();
    assert.equal(await chat.getByLabel("Target").inputValue(), "triage");
    await chat.getByText("1 selected element", { exact: true }).waitFor();
    await chat.getByRole("radio", { name: /^Selection/ }).click();
    const prompt = chat.getByLabel("Message to the agent");
    const sendPrompt = chat.getByRole("button", { name: "Send", exact: true });
    const messages = chat.getByRole("log", { name: "Messages" }).getByRole("listitem");
    const firstPrompt = "Add a fraud check below Payment.";
    const sentBefore = received.length;
    const slowPrompt = await holdPost(page, `${checkoutPath}/feedback`);
    await prompt.fill(firstPrompt);
    await prompt.press("Control+Enter");
    await slowPrompt.reached;
    // The prompt is saved before the webhook is sent, and new text is a new draft.
    await messages.getByText("Pending", { exact: true }).waitFor();
    assert.equal(await prompt.inputValue(), "");
    await prompt.fill("Label the arrows");
    assert.equal(received.length, sentBefore);
    slowPrompt.release();
    await messages.getByText("Delivered", { exact: true }).waitFor();
    await slowPrompt.stop();
    assert.equal(await prompt.inputValue(), "Label the arrows", "new text survives the request");
    await prompt.fill("");
    assert.deepEqual(
      chatRequests.map(({ path }) => path),
      ["/api/assets", `${checkoutPath}/comments`, `${checkoutPath}/feedback`],
    );
    assert.equal(chatRequests.at(-1)?.type, "application/json");

    const [chatRoot, ...noReplies] = await commentsOf(checkout);
    assert.ok(chatRoot);
    assert.equal(noReplies.length, 0);
    assert.deepEqual(chatRoot.anchor, { type: "board" });
    assert.equal(received.length, sentBefore + 1);
    const webhook = received[sentBefore];
    assert.equal(webhook?.type, "json");
    const task = feedbackEnvelope.parse(JSON.parse(webhook.envelope));
    assert.equal(task.boardRevision, (await snapshot(checkout)).revision);
    assert.equal(task.note, `${firstPrompt}\n\nReply in comment thread ${chatRoot.threadId}.`);
    assert.deepEqual(task.selectedIds, [paymentId]);
    assert.deepEqual(
      task.comments.map(({ threadId, comments }) => [threadId, comments.map(({ body }) => body)]),
      [[chatRoot.threadId, [firstPrompt]]],
    );
    assert.equal(task.screenshotScope, "selection");
    assert.ok(task.pngSha256 && task.selectionBounds);
    const shot = await context.request.get(`${origin}/api/assets/${task.pngSha256}`);
    assert.equal(shot.headers()["content-type"], "image/png");
    const png = await shot.body();
    assert.equal(new Bun.CryptoHasher("sha256").update(png).digest("hex"), task.pngSha256);
    const { pixelWidth, pixelHeight, padding, ...area } = task.selectionBounds;
    assert.deepEqual([pixelWidth, pixelHeight], [png.readUInt32BE(16), png.readUInt32BE(20)]);
    assert.ok(pixelWidth && pixelHeight);
    assert.equal(padding, 24);
    // These values let an agent convert pixels into board coordinates.
    const scale = pixelWidth / (area.width + 2 * padding);
    assert.ok(
      Math.abs(pixelHeight - scale * (area.height + 2 * padding)) <= 2,
      "the screenshot shows the selection bounds plus padding",
    );

    const agentTool = await connectAgent();
    const replyThread = /Reply in comment thread (\S+)\.$/.exec(task.note)?.[1];
    const agentReply = boardComment.parse(
      await agentTool("add_comment", {
        boardId: task.boardId,
        threadId: replyThread,
        author: "Drawing agent",
        body: "Adding the fraud check…",
      }),
    );
    assert.equal(agentReply.threadId, chatRoot.threadId);
    const reply = messages.nth(1);
    await reply.getByText("Adding the fraud check…").waitFor();
    await reply.getByText("Drawing agent", { exact: true }).waitFor();
    assert.equal(await reply.getAttribute("data-from"), "agent");
    assert.equal(await messages.first().getAttribute("data-from"), "operator");
    const agentFill = 0xffd8a8;
    assert.equal(await painted(page, agentFill), false);
    const drawn = agentBatchResult.parse(
      await agentTool("apply_board_operations", {
        boardId: task.boardId,
        idempotencyKey: `${task.deliveryId}-fraud-check`,
        baseRevision: task.boardRevision,
        operations: [
          {
            id: "fraud-check",
            type: "box",
            x: area.x + area.width / 2 - 100,
            y: area.y + area.height + 90,
            width: 200,
            height: 80,
            text: "Fraud check",
          },
          {
            id: "fraud-check-arrow",
            type: "arrow",
            x: area.x + area.width / 2,
            y: area.y + area.height,
            points: [
              [0, 0],
              [0, 90],
            ],
            startId: paymentId,
            endId: "fraud-check",
          },
        ],
      }),
    );
    assert.ok(drawn.accepted.includes("fraud-check"));
    await agentTool("apply_board_operations", {
      boardId: task.boardId,
      idempotencyKey: `${task.deliveryId}-color`,
      baseRevision: drawn.revision,
      operations: [
        {
          id: "fraud-check",
          type: "update",
          backgroundColor: "#ffd8a8",
          strokeColor: "#d9480f",
        },
      ],
    });
    await until(() => painted(page, agentFill), "agent box painted live");
    await agentTool("update_comment", {
      boardId: task.boardId,
      commentId: agentReply.id,
      body: "Done. I added a Fraud check box below Payment and connected it with an arrow.",
    });
    await reply.getByText("Done. I added a Fraud check box").waitFor();
    await reply.getByText("Adding the fraud check…").waitFor({ state: "hidden" });
    assert.deepEqual(pageLoads, [], "the agent's work appeared without a reload");
    await connected(page);
    await screenshot(page, "01-desktop-ai-chat");

    // A failed webhook stays visible and can be retried without a new prompt
    receiverStatus = 503;
    await chat.getByRole("radio", { name: /^None/ }).click();
    await prompt.fill("Name the owner of each step.");
    await sendPrompt.click();
    const failedPrompt = messages.nth(2);
    await failedPrompt.getByText("Failed", { exact: true }).waitFor();
    await failedPrompt.getByText("Feedback target returned HTTP 503").waitFor();
    assert.equal((await deliveriesOf(checkout))[0]?.status, "failed");
    await screenshot(page, "extra-chat-failed");
    receiverStatus = 200;
    await failedPrompt.getByRole("button", { name: "Retry" }).click();
    await failedPrompt.getByText("Delivered", { exact: true }).waitFor();
    await failedPrompt.getByText("2 attempts").waitFor();
    await failedPrompt.getByRole("button", { name: "Retry" }).waitFor({ state: "hidden" });
    assert.equal(received.length, sentBefore + 3);
    assert.equal(
      received[sentBefore + 1]?.envelope,
      received[sentBefore + 2]?.envelope,
      "retry sends the same message",
    );
    const second = feedbackEnvelope.parse(JSON.parse(received[sentBefore + 2]?.envelope ?? ""));
    assert.equal(second.pngSha256, null);
    assert.deepEqual(
      second.comments.map(({ threadId, comments }) => [threadId, comments.length]),
      [[chatRoot.threadId, 3]],
    );
    assert.deepEqual(
      (await deliveriesOf(checkout)).map(({ status, attempts }) => [status, attempts]),
      [
        ["delivered", 2],
        ["delivered", 1],
      ],
    );
    // An agent that doesn't name itself still doesn't look like the operator.
    await agentTool("add_comment", {
      boardId: checkout,
      threadId: chatRoot.threadId,
      body: "Who owns the fraud check?",
    });
    await messages.nth(3).getByText("Agent", { exact: true }).waitFor();
    assert.equal(await messages.nth(3).getAttribute("data-from"), "agent");

    // Nothing is sent while an edit can't be saved, and the draft stays
    await paste(page, "data:image/png;base64,AAAA");
    await rejectedEdit.waitFor();
    await prompt.fill("Move Receipt to the right.");
    await sendPrompt.click();
    await chat.getByRole("alert").getByText("Some edits aren't saved yet.").waitFor();
    assert.equal(await prompt.inputValue(), "Move Receipt to the right.");
    assert.equal((await commentsOf(checkout)).length, 4);
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Control+z");
    await connected(page);

    // A saved prompt that was never delivered can be sent again without a duplicate
    let reject = { status: 409, json: { error: "Board revision has changed" } };
    await page.route(`**${checkoutPath}/feedback`, (route) =>
      route.request().method() === "POST" ? route.fulfill(reject) : route.continue(),
    );
    await sendPrompt.click();
    const unsentPrompt = messages.nth(4);
    await unsentPrompt.getByText("Not sent", { exact: true }).waitFor();
    await unsentPrompt.getByText("The board changed while").waitFor();
    assert.equal(await prompt.inputValue(), "", "the prompt moved from the draft to the chat");
    const sendAgain = unsentPrompt.getByRole("button", { name: "Send again" });
    reject = { status: 502, json: { error: "Bad gateway" } };
    await sendAgain.click();
    await unsentPrompt.getByText("Not confirmed", { exact: true }).waitFor();
    await unsentPrompt.getByText("The agent may already have this prompt.").waitFor();
    await page.unroute(`**${checkoutPath}/feedback`);
    assert.equal(received.length, sentBefore + 3);
    await sendAgain.click();
    await unsentPrompt.getByText("Delivered", { exact: true }).waitFor();
    assert.equal(received.length, sentBefore + 4);
    assert.equal((await commentsOf(checkout)).length, 5, "the prompt was saved once");

    // A lost response and a reload never send the same prompt twice
    assert.deepEqual(pageLoads, [], "the page was never reloaded before");
    const promptKeys: (string | undefined)[] = [];
    let lost = false;
    await page.route(`**${checkoutPath}/feedback`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      promptKeys.push(sendFeedback.parse(route.request().postDataJSON()).idempotencyKey);
      if (lost) return route.continue();
      lost = true;
      // The server handles the request, but its response never arrives.
      assert.equal((await route.fetch()).status(), 200);
      await route.fulfill({ status: 502, json: { error: "Bad gateway" } });
    });
    await chat.getByRole("radio", { name: /^Board/ }).click();
    await prompt.fill("Add a refund step.");
    await sendPrompt.click();
    const lostPrompt = messages.nth(5);
    await lostPrompt.getByText("Not confirmed", { exact: true }).waitFor();
    assert.equal(received.length, sentBefore + 5, "the webhook was delivered");
    const refund = feedbackEnvelope.parse(JSON.parse(received.at(-1)?.envelope ?? ""));
    assert.equal(refund.screenshotScope, "board");
    assert.ok(refund.pngSha256);
    assert.equal(refund.selectionBounds?.pixelWidth, undefined);
    const lostComment = (await commentsOf(checkout)).at(-1);
    assert.equal(lostComment?.body, "Add a refund step.");
    const savedDeliveries = await deliveriesOf(checkout);
    assert.equal(savedDeliveries[0]?.deliveryId, refund.deliveryId);

    await page.reload();
    await connected(page);
    await page.getByRole("button", { name: "Agent chat", exact: true }).click();
    await lostPrompt.getByText("Not confirmed", { exact: true }).waitFor();
    await lostPrompt.getByText("The agent may already have this prompt.").waitFor();
    await screenshot(page, "extra-chat-not-confirmed");
    await lostPrompt.getByRole("button", { name: "Send again" }).click();
    await lostPrompt.getByText("Delivered", { exact: true }).waitFor();
    await page.unroute(`**${checkoutPath}/feedback`);
    assert.deepEqual(promptKeys, [`chat-${lostComment.id}`, `chat-${lostComment.id}`]);
    assert.equal(received.length, sentBefore + 5, "the webhook was not sent again");
    assert.deepEqual(await deliveriesOf(checkout), savedDeliveries);
    const storedLink = await page.evaluate(
      (id) => JSON.parse(localStorage.getItem("whiteboard:agent-deliveries") ?? "{}")[id],
      lostComment.id,
    );
    assert.equal(storedLink, refund.deliveryId, "the prompt shows the first delivery");

    // A page that closes while it waits for the response also keeps the prompt
    const closedRequest = Promise.withResolvers<void>();
    await page.route(`**${checkoutPath}/feedback`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fetch();
      closedRequest.resolve();
    });
    await prompt.fill("Add a refund label.");
    await sendPrompt.click();
    await closedRequest.promise;
    assert.equal(received.length, sentBefore + 6);
    await page.reload();
    await page.unroute(`**${checkoutPath}/feedback`);
    await connected(page);
    await page.getByRole("button", { name: "Agent chat", exact: true }).click();
    const closedPrompt = messages.nth(6);
    await closedPrompt.getByText("Not confirmed", { exact: true }).waitFor();
    await closedPrompt.getByRole("button", { name: "Send again" }).click();
    await closedPrompt.getByText("Delivered", { exact: true }).waitFor();
    assert.equal(received.length, sentBefore + 6, "the webhook was not sent again");
    await page.reload();
    await connected(page);
    await page.getByRole("button", { name: "Agent chat", exact: true }).click();
    await closedPrompt.getByText("Delivered", { exact: true }).waitFor();
    assert.equal(await messages.getByRole("button", { name: "Send again" }).count(), 0);
    pageLoads.length = 0;

    // New chats are separate threads, and Comments shows each one as an agent chat
    await chat.getByRole("button", { name: "New chat" }).click();
    await chat.getByText("Ask the agent to change this board.").waitFor();
    await prompt.fill("Suggest a title for this board.");
    await sendPrompt.click();
    await messages.getByText("Delivered", { exact: true }).waitFor();
    assert.equal(await messages.count(), 1);
    const newRoot = (await commentsOf(checkout)).at(-1);
    assert.ok(newRoot && newRoot.threadId === newRoot.id && newRoot.id !== chatRoot.threadId);
    const picker = chat.getByLabel("Chat", { exact: true });
    assert.equal(await picker.inputValue(), newRoot.threadId);
    assert.equal(received.length, sentBefore + 7);

    await page.getByRole("button", { name: "Comments, 2 open" }).click();
    const chatThread = comments(page).getByRole("listitem", { name: "Comment 1", exact: true });
    await chatThread.getByText("Agent chat", { exact: true }).waitFor();
    await chatThread.getByRole("button", { name: "Reply" }).click();
    await chatThread.getByLabel("Reply to comment 1").fill("The payments team owns it.");
    await chatThread.getByRole("button", { name: "Reply" }).click();
    await chatThread.getByText("The payments team owns it.").waitFor();
    const ownerReply = (await commentsOf(checkout)).at(-1);
    assert.equal(ownerReply?.body, "The payments team owns it.");
    assert.equal(ownerReply.author, "Operator (comment)", "a reply is not a prompt");
    assert.equal(received.length, sentBefore + 7, "a reply is not sent");
    await chatThread.getByRole("button", { name: "Resolve" }).click();
    await page.getByRole("button", { name: "Comments, 1 open" }).waitFor();
    assert.deepEqual(pageLoads, [], "the page was never reloaded");

    // A reload keeps the chats and their delivery states
    await page.reload();
    await connected(page);
    await page.getByRole("button", { name: "Agent chat", exact: true }).click();
    await picker.selectOption(chatRoot.threadId);
    await messages.nth(2).getByText("2 attempts").waitFor();
    const ownerMessage = messages.nth(7);
    await ownerMessage.getByText("The payments team owns it.").waitFor();
    assert.equal(await ownerMessage.getAttribute("data-from"), "operator");
    assert.equal(await ownerMessage.locator(".delivery").count(), 0);
    // A new prompt reopens a resolved chat, so agents that list open threads find it.
    await chat.getByRole("radio", { name: /^None/ }).click();
    await prompt.fill("Thanks. Add the owner to the box.");
    await sendPrompt.click();
    await messages.nth(8).getByText("Delivered", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Comments, 2 open" }).waitFor();
    const reopened = feedbackEnvelope
      .parse(JSON.parse(received.at(-1)?.envelope ?? ""))
      .comments.find(({ threadId }) => threadId === chatRoot.threadId);
    assert.equal(reopened?.resolved, false);
    assert.equal(reopened.comments.length, 9);
    await page.getByRole("button", { name: "Close agent chat" }).click();

    const mobileChat = await context.newPage();
    watch(mobileChat);
    await mobileChat.setViewportSize({ width: 390, height: 844 });
    await mobileChat.goto(`${origin}/boards/${checkout}`);
    await connected(mobileChat);
    await mobileChat.getByRole("button", { name: "Agent chat", exact: true }).click();
    const mobilePanel = mobileChat.getByRole("complementary", { name: "Agent chat" });
    await mobilePanel.getByLabel("Chat", { exact: true }).selectOption(chatRoot.threadId);
    const lastMessage = mobilePanel.getByText("Thanks. Add the owner to the box.");
    await lastMessage.waitFor();
    // Delivery states load after the messages and make them taller.
    await mobilePanel.getByText("2 attempts").waitFor();
    await mobileChat.waitForTimeout(300);
    const mobileMessages = mobilePanel.locator(".chat-scroll");
    const chatAtEnd = () =>
      mobileMessages.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2);
    assert.ok(await chatAtEnd(), "the chat opens at its latest message");
    assert.ok(
      await mobileChat.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      "no horizontal overflow",
    );
    const sendBox = await mobilePanel
      .getByRole("button", { name: "Send", exact: true })
      .boundingBox();
    assert.ok(sendBox && sendBox.y + sendBox.height <= 844, "Send is on screen");
    await screenshot(mobileChat, "02-mobile-ai-chat");

    // New messages don't move a reader who scrolled up, and reopening shows the latest one
    const scrollTop = () => mobileMessages.evaluate((el) => el.scrollTop);
    await mobileMessages.hover();
    await mobileChat.mouse.wheel(0, -5000);
    await until(async () => (await scrollTop()) === 0, "scrolled to the first message");
    await agentTool("add_comment", {
      boardId: checkout,
      threadId: chatRoot.threadId,
      author: "Drawing agent",
      body: "The box now names its owner.",
    });
    await mobilePanel.getByText("The box now names its owner.").waitFor();
    await mobileChat.waitForTimeout(300);
    assert.equal(await scrollTop(), 0);
    await mobilePanel.getByRole("button", { name: "Close agent chat" }).click();
    await mobileChat.getByRole("button", { name: "Agent chat", exact: true }).click();
    await until(chatAtEnd, "the chat reopens at its latest message");

    for (const viewport of [
      { width: 844, height: 390 },
      { width: 900, height: 700 },
    ]) {
      await mobileChat.setViewportSize(viewport);
      const send = mobilePanel.getByRole("button", { name: "Send", exact: true });
      await send.scrollIntoViewIfNeeded();
      for (const target of [
        send,
        mobileChat.getByRole("button", { name: "Send to agent" }).first(),
      ]) {
        const box = await target.boundingBox();
        assert.ok(
          box && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height,
          `controls fit at ${viewport.width}×${viewport.height}`,
        );
      }
    }
    await mobileChat.close();
    await page.goto(`${origin}/boards/${architecture}`);
    await connected(page);

    // Small screens
    const phone = await context.newPage();
    watch(phone);
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.goto(`${origin}/boards/${architecture}`);
    await connected(phone);
    const fits = async () =>
      assert.ok(
        await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        "no horizontal overflow",
      );
    await fits();
    await screenshot(phone, "05-mobile-workspace");
    await phone.getByRole("button", { name: "Show boards" }).click();
    await screenshot(phone, "extra-mobile-boards");
    await phone.getByRole("link", { name: "Moodboard" }).click();
    await phone.getByRole("heading", { level: 1, name: "Moodboard" }).waitFor();
    await sidebar(phone).waitFor({ state: "hidden" });
    await phone.goBack();
    await connected(phone);
    await phone.getByRole("button", { name: "Comments, 2 open" }).click();
    await screenshot(phone, "extra-mobile-comments");
    await firstThread(phone).getByRole("button", { name: "Rectangle “SQLite”" }).click();
    await comments(phone).waitFor({ state: "hidden" });
    await phone.getByRole("button", { name: "Show comment 1" }).click();
    await firstThread(phone).waitFor();
    await phone.getByRole("button", { name: "Send to agent" }).first().click();
    await screenshot(phone, "extra-mobile-feedback");
    await fits();
    await phone.getByRole("button", { name: "Close send to agent" }).click();
    await phone.getByRole("button", { name: "Import Mermaid diagram" }).click();
    await phone.getByRole("button", { name: "Use an example" }).click();
    await phone.locator(".mermaid-canvas canvas").waitFor();
    await screenshot(phone, "extra-mobile-mermaid");
    await fits();
    await phone.close();

    // Deleting an open board, and deleting a project that still has boards
    await page.getByRole("button", { name: "Show boards" }).click();
    await boardAction(page, "Sync architecture", "Delete…");
    await dialog(page, "Delete “Sync architecture”?")
      .getByRole("button", { name: "Delete board" })
      .click();
    await until(() => boardOf(page) === "default", "left the deleted board");
    await other.getByRole("heading", { name: "This board isn't available" }).waitFor();
    await other.getByRole("heading", { level: 1, name: "Board not found" }).waitFor();
    await screenshot(other, "extra-board-missing");
    await other.getByRole("button", { name: "Open the default board" }).click();
    await connected(other);
    await sidebar(page).getByRole("button", { name: "Actions for project Studio" }).click();
    await page.getByRole("button", { name: "Delete…" }).locator("visible=true").click();
    const removeProject = dialog(page, "Delete “Studio”?");
    await removeProject.getByText("2 boards will move to “Default”.").waitFor();
    await removeProject.getByRole("button", { name: "Delete project" }).click();
    await removeProject.waitFor({ state: "hidden" });
    const left = project.array().parse(await get("/api/projects"));
    assert.ok(!left.some(({ id }) => id === studio.id));
    assert.equal(left.find(({ id }) => id === engine.id)?.parentId, null);
    assert.equal((await boards()).find(({ id }) => id === moodboard)?.projectId, "default");

    assert.deepEqual([...external], [], "no external requests");
    assert.deepEqual(problems, []);
    console.log(
      "Chromium passed projects and boards, guarded board switches, Mermaid import, live comments, agent delivery with retry, agent chat over JSON webhooks and MCP, and small screens.",
    );
  } catch (error) {
    for (const context of browser.contexts()) {
      for (const [index, page] of context.pages().entries()) {
        await screenshot(page, `failure-${index}`).catch(() => {});
      }
    }
    throw error;
  } finally {
    await browser.close();
  }
} finally {
  await server.stop();
  await receiver.stop(true);
  await rm(directory, { recursive: true, force: true });
}
