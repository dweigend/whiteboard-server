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
  boardSummary,
  feedbackDelivery,
  feedbackEnvelope,
  libraryListResponse,
  originOf,
  project,
  scene,
  sendFeedback,
} from "../packages/shared/src";
import { WhiteboardClient } from "../packages/shared/src/client";
import { mcpResponse, type mcpTools } from "../packages/shared/src/mcp";

const token = "browser-fixture";
const shots = process.env.BROWSER_SCREENSHOTS;
const directory = await mkdtemp(join(tmpdir(), "whiteboard-app-"));

const received: string[] = [];
const receivedPaths: string[] = [];
let receiverStatus = 200;
const receiver = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    assert.equal(req.headers.get("content-type"), "application/json");
    received.push(await req.text());
    receivedPaths.push(new URL(req.url).pathname);
    return new Response(null, { status: receiverStatus });
  },
});
const secret = "receiver-secret";
const server = startServer({
  DATA_DIR: directory,
  PORT: "0",
  AUTH_MODE: "token",
  WHITEBOARD_API_TOKEN: token,
  STT_ENDPOINT_URL: new URL("transcribe", receiver.url).href,
  FEEDBACK_TARGETS_JSON: JSON.stringify([
    // The Magic Pen must skip this target, because its agents expect a form.
    { id: "archive", name: "Archive", url: receiver.url.href, format: "multipart" },
    { id: "drawing-agent", name: "Drawing agent", url: receiver.url.href, format: "json", secret },
    { id: "review-agent", name: "Review agent", url: `${receiver.url.href}review`, format: "json" },
  ]),
});
const origin = server.url.origin;
// Most installations have no webhook. Agents then find their tasks over MCP.
const quietDirectory = await mkdtemp(join(tmpdir(), "whiteboard-quiet-"));
const quiet = startServer({
  DATA_DIR: quietDirectory,
  PORT: "0",
  AUTH_MODE: "token",
  WHITEBOARD_API_TOKEN: token,
});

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
async function connectAgent(url = origin) {
  const client = new WhiteboardClient({ url, token });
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
  const size = page.viewportSize();
  if (size) await page.mouse.move(size.width / 2, size.height - 1);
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
const dialog = (page: Page, name: string | RegExp) => page.getByRole("dialog", { name });
const title = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });

async function openBoards(page: Page) {
  if (await sidebar(page).isVisible()) return;
  await page.getByRole("button", { name: /^Show boards/ }).click();
  await sidebar(page).waitFor();
}

async function switchTo(page: Page, name: string) {
  await openBoards(page);
  await sidebar(page).getByRole("link", { name }).click();
  await title(page, name).waitFor();
  await sidebar(page).waitFor({ state: "hidden" });
  await connected(page);
}

async function createBoard(page: Page, name: string, projectName: string, target?: string) {
  await openBoards(page);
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
  await title(page, name).waitFor();
  await connected(page);
  return boardOf(page);
}

async function boardAction(page: Page, board: string, action: string) {
  await openBoards(page);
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

/** Converts board coordinates to the screen, for a board that was just opened at 100%. */
async function screenMap(page: Page, boardId: string, base = origin) {
  const response = await fetch(`${base}/api/boards/${boardId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const { elements } = scene.parse(await response.json());
  const xs = elements.flatMap(({ x = 0, width = 0, points }) =>
    points ? points.map(([dx]) => x + dx) : [x, x + width],
  );
  const ys = elements.flatMap(({ y = 0, height = 0, points }) =>
    points ? points.map(([, dy]) => y + dy) : [y, y + height],
  );
  const canvas = await page.locator(".excalidraw canvas.interactive").boundingBox();
  assert.ok(canvas);
  const originX = canvas.x + canvas.width / 2 - (Math.min(...xs) + Math.max(...xs)) / 2;
  const originY = canvas.y + canvas.height / 2 - (Math.min(...ys) + Math.max(...ys)) / 2;
  return (x: number, y: number) => ({ x: originX + x, y: originY + y });
}
type ToScreen = Awaited<ReturnType<typeof screenMap>>;

async function reopen(page: Page, boardId: string, base = origin) {
  await page.goto(`${base}/boards/${boardId}`);
  await connected(page);
  await page.waitForTimeout(300);
  return screenMap(page, boardId, base);
}

async function selectAt(page: Page, { x, y }: { x: number; y: number }) {
  await page.locator(".excalidraw").focus();
  await page.keyboard.press("Escape");
  await page.keyboard.press("v");
  await page.mouse.click(x, y);
}

/** Clicks beside the label of a shape, because a label click can start text editing. */
async function selectShape(page: Page, boardId: string, label: string, toScreen: ToScreen) {
  const { elements } = await snapshot(boardId);
  const text = elements.find((el) => el.type === "text" && el.text === label);
  const shape = elements.find((el) => el.id === text?.containerId);
  assert.ok(shape, `shape labelled ${label}`);
  const { x = 0, y = 0, width = 0, height = 0 } = shape;
  await selectAt(page, toScreen(x + 10, y + height / 2));
  return { id: shape.id, x, y, width, height };
}

const pins = (page: Page) => page.locator("button.pin");
const pin = (page: Page, text: string) =>
  page.locator("button.pin").and(page.getByRole("button", { name: text }));
const pinStatus = (page: Page, text: string) => pin(page, text).getAttribute("data-status");
const composer = (page: Page) => page.getByRole("region", { name: "Ask AI" });
const card = (page: Page) => page.locator(".pin-card");
const suggestions = (page: Page) => page.getByRole("listbox", { name: "Suggestions" });
const options = (page: Page) => suggestions(page).locator(".suggestion-label").allTextContents();
const highlighted = (page: Page) =>
  suggestions(page).locator('[aria-selected="true"] .suggestion-label').allTextContents();
const agentRow = (page: Page) => page.locator(".agent-row");
const agentName = (page: Page) => agentRow(page).locator(".agent-name").textContent();
const queueButton = (page: Page) => page.getByRole("button", { name: /^AI tasks/ });
const library = (page: Page) => page.getByRole("complementary", { name: "Library" });

const diagram = `flowchart LR
  Web[Web app] -->|WebSocket| API[Board API]
  Agent[Coding agent] -->|REST| API
  API --> DB[SQLite]
  API --> Files[Asset store]`;

const checkoutDiagram = `flowchart TD
  Cart --> Payment --> Receipt`;

try {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    context.setDefaultTimeout(10_000);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const signIn = await context.request.post(`${origin}/api/session`, {
      headers: { Origin: origin },
      data: { token },
    });
    assert.equal(signIn.status(), 204);

    const problems: string[] = [];
    const external = new Set<string>();
    function watch(page: Page, home = origin) {
      page.on("pageerror", (error) => problems.push(error.message));
      page.on("console", (entry) => {
        const text = entry.text();
        if (entry.type() === "error" && !/status of (?:401|404|409|502)/.test(text))
          problems.push(text);
      });
      page.on("request", (request) => {
        const { protocol, origin: source } = new URL(request.url());
        if (/^https?:$/.test(protocol) && source !== home) external.add(request.url());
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
    let dropConnection = async () => {};
    await page.routeWebSocket("**/ws?*", (client) => {
      dropConnection = () => client.close();
      const upstream = client.connectToServer();
      client.onMessage((wire) => {
        if (holdEdits) held.push(() => upstream.send(wire));
        else upstream.send(wire);
      });
    });
    await page.goto(origin);
    await connected(page);

    // Nothing but the board and its tools
    const viewport = page.viewportSize();
    const canvasBox = await page.locator(".excalidraw canvas.interactive").boundingBox();
    assert.deepEqual(canvasBox, { x: 0, y: 0, ...viewport }, "the canvas fills the window");
    assert.equal(await page.locator("header:visible").count(), 0, "no header bar");
    assert.equal(await page.getByRole("complementary").count(), 0, "no side panels");
    assert.ok(await sidebar(page).isHidden(), "boards are closed by default");
    const externalLinks = () => page.locator('a[href^="http"]:visible').count();
    const menuButton = page.locator(".main-menu-trigger");
    await menuButton.click();
    const menu = page.locator(".dropdown-menu");
    for (const item of ["Export image...", "Find on canvas", "Show grid", "Dark mode"]) {
      await menu.getByText(item, { exact: true }).waitFor();
    }
    await menu.getByText("Canvas background").waitFor();
    assert.equal(await menu.locator("a").count(), 0);
    assert.doesNotMatch(await menu.innerText(), /excalidraw|github|follow|discord|\bx\b|help/i);
    await menu.getByText("Show grid").click();
    await menuButton.click();
    await menu.getByText("Hide grid").click();
    await menuButton.click();
    await menu.getByText("Dark mode").click();
    const darkMode = () =>
      page.evaluate(
        () =>
          document.documentElement.dataset.theme === "dark" &&
          !!document.querySelector(".excalidraw.theme--dark"),
      );
    await until(darkMode, "dark mode everywhere");
    await page.reload();
    await connected(page);
    assert.ok(await darkMode(), "a reload keeps dark mode");
    await menuButton.click();
    await menu.getByText("Light mode").click();
    await until(async () => !(await darkMode()), "light mode again");

    // Excalidraw's community library can't be reached from anywhere
    const upstreamLibrary = page.locator(".default-sidebar-trigger, .sidebar-triggers");
    assert.equal(await upstreamLibrary.locator("visible=true").count(), 0);
    await menuButton.click();
    await menu.getByText("Find on canvas").click();
    await page.locator(".default-sidebar").getByPlaceholder("Find text on canvas").waitFor();
    assert.equal(await upstreamLibrary.locator("visible=true").count(), 0);
    assert.equal(await page.getByText("Browse libraries").count(), 0);
    await page.locator(".default-sidebar .sidebar__close").click();
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("?");
    await page.getByText("Keyboard shortcuts").first().waitFor();
    assert.equal(await externalLinks(), 0, "help doesn't link to other sites");
    await page.keyboard.press("Escape");

    // Projects and boards
    await openBoards(page);
    await sidebar(page).getByRole("button", { name: "New project" }).click();
    const newProject = dialog(page, "New project");
    // Escape closes the dialog first and keeps the drawer.
    await page.keyboard.press("Escape");
    await newProject.waitFor({ state: "hidden" });
    assert.ok(await sidebar(page).isVisible());
    await page.keyboard.press("Escape");
    await sidebar(page).waitFor({ state: "hidden" });
    await openBoards(page);
    await sidebar(page).getByRole("button", { name: "New project" }).click();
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
    assert.ok(await sidebar(page).isHidden(), "a new board opens without the drawer");
    const mockups = await createBoard(page, "Settings mockup", "Studio");
    const architecture = await createBoard(page, "Sync architecture", "Drawing engine", "Archive");
    const boards = async () =>
      boardMetadata.array().parse(await get("/api/boards?includeArchived=true"));
    const saved = (await boards()).find(({ id }) => id === architecture);
    assert.equal(saved?.projectId, engine.id);
    assert.equal(saved?.feedbackTargetId, "archive");

    await openBoards(page);
    const link = (name: string) => sidebar(page).getByRole("link", { name });
    const moodboardRow = sidebar(page)
      .locator("li.row")
      .filter({ has: page.getByRole("link", { name: "Moodboard", exact: true }) });
    await moodboardRow.hover();
    await moodboardRow.getByRole("button", { name: "Copy board link" }).click();
    await moodboardRow.getByRole("button", { name: "Board link copied" }).waitFor();
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      `${origin}/boards/${moodboard}`,
    );
    assert.equal(boardOf(page), architecture, "copying another board keeps the current board open");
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
    await settings.waitFor({ state: "hidden" });

    // A switch saves pending edits and resets the editor
    await switchTo(page, "Moodboard");
    assert.equal(boardOf(page), moodboard);
    await page.getByRole("button", { name: "Show boards, current board: Moodboard" }).waitFor();
    await openBoards(page);
    await draw(page);
    await sidebar(page).waitFor({ state: "hidden" });
    await switchTo(page, "Settings screen");
    assert.equal((await snapshot(moodboard)).elements.length, 1, "edit saved before the switch");
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Control+z");
    assert.equal((await snapshot(mockups)).elements.length, 0, "boards do not share state");
    await page.goBack();
    await title(page, "Moodboard").waitFor();
    await connected(page);
    await page.goForward();
    await title(page, "Settings screen").waitFor();
    await connected(page);

    // Unsaved edits block the switch until the operator decides
    holdEdits = true;
    await draw(page);
    const unsaved = dialog(page, "Leave without saving?");
    await openBoards(page);
    await link("Moodboard").click();
    await unsaved.getByRole("button", { name: "Stay on this board" }).click();
    assert.equal(boardOf(page), mockups);
    await page.evaluate(() => history.back());
    await unsaved.getByRole("button", { name: "Stay on this board" }).click();
    await until(() => boardOf(page) === mockups, "Back keeps the open board in the URL");
    await title(page, "Settings screen").waitFor();
    holdEdits = false;
    for (const forward of held.splice(0)) forward();
    await connected(page);
    assert.equal((await snapshot(mockups)).elements.length, 1, "held edit was kept and saved");
    holdEdits = true;
    await draw(page, -300);
    await openBoards(page);
    await link("Moodboard").click();
    await unsaved.getByRole("button", { name: "Discard and leave" }).click();
    await title(page, "Moodboard").waitFor();
    holdEdits = false;
    held.length = 0;
    await connected(page);
    assert.equal((await snapshot(mockups)).elements.length, 1, "discarded edit was not saved");

    // An edit that fails local validation also counts as unsaved
    const rejectedEdit = page.getByRole("alert").getByText("Inline Base64 data");
    await paste(page, "data:image/png;base64,AAAA");
    await rejectedEdit.waitFor();
    await openBoards(page);
    await link("Settings screen").click();
    await unsaved.getByRole("button", { name: "Stay on this board" }).click();
    assert.equal(boardOf(page), moodboard);
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Control+z");
    await switchTo(page, "Settings screen");
    await paste(page, "data:image/png;base64,AAAA");
    await rejectedEdit.waitFor();
    await openBoards(page);
    await link("Moodboard").click();
    await unsaved.getByRole("button", { name: "Discard and leave" }).click();
    await title(page, "Moodboard").waitFor();
    await connected(page);
    for (const id of [moodboard, mockups]) {
      assert.equal((await snapshot(id)).elements.length, 1, "rejected edit was not saved");
    }

    // Diagrams come from agents. Pasted Mermaid code stays text, and the menu entry is gone
    const scratch = await createBoard(page, "Mermaid paste", "Studio");
    await paste(page, 'pie title Time\n  "Drawing" : 70\n  "Talking" : 30');
    const pasted = await until(async () => {
      const { elements } = await snapshot(scratch);
      return elements.length ? elements : undefined;
    }, "pasted Mermaid code reached the server");
    assert.ok(
      pasted.every(({ type }) => type === "text"),
      "Mermaid code stays text",
    );
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Escape");
    await page.getByTitle("More tools").click();
    await page.getByText("Frame tool", { exact: true }).waitFor();
    await page.getByText("Laser pointer", { exact: true }).waitFor();
    for (const entry of ["Mermaid to Excalidraw", "Generate", "Web Embed"]) {
      assert.ok(await page.getByText(entry, { exact: true }).isHidden(), entry);
    }
    await page.keyboard.press("Escape");
    await connected(page);
    assert.equal(await page.locator(".message").count(), 0, "no edit was rejected");
    await switchTo(page, "Moodboard");
    await boardAction(page, "Mermaid paste", "Delete…");
    await dialog(page, "Delete “Mermaid paste”?")
      .getByRole("button", { name: "Delete board" })
      .click();
    await link("Mermaid paste").waitFor({ state: "hidden" });

    // An agent imports a diagram, live in two tabs
    await switchTo(page, "Sync architecture");
    const other = await context.newPage();
    watch(other);
    await other.goto(`${origin}/boards/${architecture}`);
    await connected(other);
    const loads: string[] = [];
    other.on("framenavigated", (frame) => loads.push(frame.url()));
    const client = new WhiteboardClient({ url: origin, token });
    await client.importMermaid(architecture, { source: diagram });
    const painted = (target: Page, color: number) =>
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
    for (const target of [page, other]) {
      await target
        .getByRole("button", { name: "Scroll back to content" })
        .click({ timeout: 1500 })
        .catch(() => {});
      await until(() => painted(target, 0x1e1e1e), "diagram painted live");
    }
    assert.deepEqual(loads, []);
    await reopen(page, architecture);
    await page.locator(".excalidraw").focus();
    await menuButton.click();
    await menu.getByText("Find on canvas").waitFor();
    await screenshot(page, "01-desktop-clean-canvas");
    await page.keyboard.press("Escape");
    await other.close();

    // Without a webhook, a task simply waits for an agent that works over MCP
    const quietOrigin = quiet.url.origin;
    const quietContext = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    quietContext.setDefaultTimeout(10_000);
    await quietContext.request.post(`${quietOrigin}/api/session`, {
      headers: { Origin: quietOrigin },
      data: { token },
    });
    const quietPage = await quietContext.newPage();
    watch(quietPage, quietOrigin);
    const quietPosts: string[] = [];
    quietPage.on("request", (request) => {
      if (request.method() === "POST") quietPosts.push(new URL(request.url()).pathname);
    });
    await quietPage.goto(quietOrigin);
    await connected(quietPage);
    await queueButton(quietPage).click();
    await quietPage.getByText("No tasks yet.").waitFor();
    await quietPage.getByLabel("Ask about the whole board").fill("Sketch a landing page.");
    await quietPage.keyboard.press("Enter");
    const quietAgent = await connectAgent(quietOrigin);
    const openTasks = async (boardId: string, tool: typeof quietAgent) => {
      const result = await tool("list_comments", { boardId, kind: "ai_task", status: "open" });
      return boardComment.array().parse((result as { comments: unknown }).comments);
    };
    const [emptyTask] = await until(async () => {
      const tasks = await openTasks("default", quietAgent);
      return tasks.length ? tasks : undefined;
    }, "a task on an empty board");
    assert.deepEqual(emptyTask?.anchor, { type: "board" });
    assert.equal(emptyTask.snapshotSha256, null, "an empty board has no screenshot");
    await draw(quietPage);
    await quietPage.keyboard.press("Shift+M");
    await composer(quietPage).getByText("Rectangle", { exact: true }).waitFor();
    await quietPage.keyboard.type("Make this a hero section.");
    await quietPage.keyboard.press("Enter");
    await until(
      async () => (await pinStatus(quietPage, "Make this a hero section.")) === "open",
      "a pin that waits for an agent",
    );
    const waiting = (await openTasks("default", quietAgent)).at(-1);
    assert.equal(waiting?.anchor.type, "element");
    assert.ok(waiting.snapshotSha256);
    await pin(quietPage, "Make this a hero section.").click();
    await card(quietPage).getByText("Queued").waitFor();
    await quietPage.waitForTimeout(300);
    await queueButton(quietPage).click();
    assert.equal(await agentName(quietPage), "No agent");
    await agentRow(quietPage).getByText("2 queued").waitFor();
    await quietPage.keyboard.press("Escape");
    await boardAction(quietPage, "Whiteboard", "Board settings…");
    await dialog(quietPage, "Board settings").getByLabel("Description").waitFor();
    assert.equal(
      await quietPage.getByLabel("Default agent target").count(),
      0,
      "nothing to choose",
    );
    await quietPage.keyboard.press("Escape");
    await quietPage.keyboard.press("Escape");
    assert.equal(await quietPage.getByRole("alert").count(), 0, "no errors without a webhook");
    assert.equal(await quietPage.locator(".delivery, [data-retry]").count(), 0);
    assert.deepEqual(quietPosts, [
      "/api/boards/default/comments",
      "/api/assets",
      "/api/boards/default/comments",
    ]);
    await quietContext.close();

    // Magic Pen on a selection: the composer closes at once and the work goes on
    const checkout = await createBoard(page, "Checkout flow", "Drawing engine", "Drawing agent");
    await client.importMermaid(checkout, { source: checkoutDiagram });
    const colors = ["#e8744f", "#f2c078", "#3d7068"];
    const inspiration = await client.applyBoardOperations(checkout, {
      idempotencyKey: "inspiration",
      baseRevision: (await snapshot(checkout)).revision,
      operations: [
        {
          id: "inspiration",
          type: "frame",
          x: -440,
          y: 345,
          width: 300,
          height: 150,
          name: "Mood",
        },
        ...colors.map((_, index) => ({
          id: `swatch-${index}`,
          type: "ellipse" as const,
          x: -415 + index * 88,
          y: 383,
          width: 74,
          height: 74,
          frameId: "inspiration",
        })),
      ],
    });
    await client.applyBoardOperations(checkout, {
      idempotencyKey: "swatches",
      baseRevision: inspiration.revision,
      operations: colors.map((color, index) => ({
        id: `swatch-${index}`,
        type: "update" as const,
        backgroundColor: color,
        strokeColor: color,
        fillStyle: "solid",
      })),
    });
    let toScreen = await reopen(page, checkout);
    const second = await context.newPage();
    watch(second);
    await second.goto(`${origin}/boards/${checkout}`);
    await connected(second);
    const pageLoads: string[] = [];
    for (const target of [page, second]) {
      target.on("framenavigated", (frame) => pageLoads.push(frame.url()));
    }
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
    });
    const checkoutPath = `/api/boards/${checkout}`;
    const magicPen = page.getByRole("button", { name: "Magic Pen" });
    const hint = page.getByText("Choose where the AI should work");

    const payment = await selectShape(page, checkout, "Payment", toScreen);
    await magicPen.click();
    await composer(page).getByText("Rectangle “Payment”").waitFor();
    assert.equal(await magicPen.getAttribute("aria-pressed"), "true");
    await composer(page).getByRole("button", { name: "Microphone" }).waitFor();
    const prompt = page.getByLabel("Task for the AI");
    assert.ok(await prompt.evaluate((el) => document.activeElement === el));
    const composerBox = await composer(page).boundingBox();
    const paymentEnd = toScreen(payment.x + payment.width, payment.y);
    assert.ok(composerBox && Math.abs(composerBox.x - paymentEnd.x) < 40, "beside the selection");
    // Capital letters in a prompt aren't shortcuts, and closing keeps the text.
    await page.keyboard.type("Make it safer.");
    assert.equal(await prompt.inputValue(), "Make it safer.");
    await page.keyboard.press("Escape");
    await composer(page).waitFor({ state: "hidden" });
    await page.keyboard.press("Shift+M");
    assert.equal(await prompt.inputValue(), "Make it safer.");
    const firstTask = "Add a fraud check next to Payment.";
    await prompt.fill(firstTask);
    await prompt.press("Shift+Enter");
    assert.equal(await prompt.inputValue(), `${firstTask}\n`);
    const slowTask = await holdPost(page, `${checkoutPath}/comments`);
    await prompt.press("Enter");
    await composer(page).waitFor({ state: "hidden" });
    assert.equal(await pinStatus(page, firstTask), "saving", "the pin appears at once");
    await slowTask.reached;

    // Magic Pen on a point, while the first task is still being saved
    await selectAt(page, toScreen(400, 500));
    await page.keyboard.press("Shift+M");
    await hint.waitFor();
    await page.keyboard.press("Escape");
    await hint.waitFor({ state: "hidden" });
    await page.keyboard.press("Shift+M");
    await hint.waitFor();
    await page.keyboard.press("Shift+M");
    await hint.waitFor({ state: "hidden" });
    await page.keyboard.press("Shift+M");
    await hint.waitFor();
    await page.keyboard.press("r");
    await hint.waitFor({ state: "hidden" });
    await page.keyboard.press("v");
    await page.keyboard.press("Shift+M");
    const spot = toScreen(-80, 400);
    await page.mouse.click(spot.x, spot.y);
    await composer(page).getByText("This point").waitFor();
    const pointTask = "Suggest three names for the receipt page.";
    await page.keyboard.type(pointTask);
    await page.keyboard.press("Enter");
    await until(
      async () => (await pinStatus(page, pointTask)) === "open",
      "the second task was saved before the first",
    );
    assert.equal(await pinStatus(page, firstTask), "saving");
    slowTask.release();
    await until(async () => (await pinStatus(page, firstTask)) === "open", "first task saved");
    await slowTask.stop();
    await until(() => received.length === 2, "both tasks were sent to the agent");
    await page.getByRole("button", { name: "AI tasks, 2 pending" }).waitFor();
    await second.getByRole("button", { name: "AI tasks, 2 pending" }).waitFor();

    // Drawing on without a pause doesn't delay a task
    await page.keyboard.press("Shift+M");
    const quick = toScreen(300, 250);
    await page.mouse.click(quick.x, quick.y);
    const quickTask = "Save this while I draw.";
    await page.keyboard.type(quickTask);
    await page.keyboard.press("Enter");
    const strokeStart = toScreen(300, 500);
    await page.keyboard.press("p");
    await page.mouse.move(strokeStart.x, strokeStart.y);
    await page.mouse.down();
    let moves = 0;
    while ((await pinStatus(page, quickTask)) !== "open") {
      assert.ok(++moves < 100, "the pin was saved during the stroke");
      await page.mouse.move(strokeStart.x + moves, strokeStart.y + (moves % 2) * 20);
      await Bun.sleep(20);
    }
    await page.mouse.move(strokeStart.x + moves + 60, strokeStart.y, { steps: 5 });
    await page.mouse.up();
    await connected(page);
    await page.keyboard.press("Control+z");
    await page.keyboard.press("v");
    await until(() => received.length === 3, "the quick task was sent");
    await pin(page, quickTask).click();
    await card(page).getByRole("button", { name: "Delete", exact: true }).click();
    await card(page).getByRole("button", { name: "Delete", exact: true }).click();
    await pin(page, quickTask).waitFor({ state: "hidden" });
    assert.equal(await card(page).count(), 0);
    await connected(page);

    // Clicking an element with the pen anchors the task to it
    await page.keyboard.press("Shift+M");
    const receiptShape = (await snapshot(checkout)).elements.find(({ text }) => text === "Receipt");
    const onReceipt = toScreen((receiptShape?.x ?? 0) + 5, (receiptShape?.y ?? 0) + 5);
    await page.mouse.move(onReceipt.x, onReceipt.y);
    await page.locator(".placement-outline").waitFor();
    await page.mouse.click(onReceipt.x, onReceipt.y);
    await composer(page).getByText("Rectangle “Receipt”").waitFor();
    const elementTask = "Use a calmer name.";
    await page.keyboard.type(elementTask);
    await page.keyboard.press("Enter");
    await until(() => received.length === 4, "the last task was sent");

    const tasks = await commentsOf(checkout);
    const taskOf = (body: string) => {
      const found = tasks.find((entry) => entry.body === body);
      assert.ok(found, body);
      return found;
    };
    const fraud = taskOf(firstTask);
    const names = taskOf(pointTask);
    const calmer = taskOf(elementTask);
    for (const task of [fraud, names, calmer]) {
      assert.deepEqual([task.kind, task.status, task.threadId], ["ai_task", "open", task.id]);
      assert.ok(task.snapshotSha256);
      const shot = Buffer.from(await client.downloadAsset(task.snapshotSha256));
      assert.deepEqual([...shot.subarray(0, 4)], [137, 80, 78, 71]);
    }
    assert.equal(fraud.anchor.type === "element" && fraud.anchor.elementId, payment.id);
    assert.equal(
      calmer.anchor.type === "element" && calmer.anchor.elementId,
      receiptShape?.containerId,
    );
    assert.ok(names.anchor.type === "point");
    assert.ok(Math.abs(names.anchor.x + 80) < 1 && Math.abs(names.anchor.y - 400) < 1);
    assert.deepEqual(
      (await openTasks(checkout, await connectAgent())).map(({ id }) => id).sort(),
      [fraud.id, names.id, calmer.id].sort(),
      "agents without a webhook find the same tasks",
    );

    // The webhook describes the same task as the pin
    const envelopes = received.map((body) => feedbackEnvelope.parse(JSON.parse(body)));
    const envelopeOf = (body: string) => {
      const found = envelopes.find(({ note }) => note.startsWith(`${body}\n\n`));
      assert.ok(found, body);
      return found;
    };
    const task = envelopeOf(firstTask);
    assert.ok(task.note.includes(`Reply in comment thread ${fraud.threadId}.`));
    assert.equal(task.pngSha256, fraud.snapshotSha256);
    assert.equal(task.screenshotScope, "selection");
    assert.deepEqual(task.selectedIds, [payment.id]);
    assert.ok(task.comments.some(({ threadId }) => threadId === fraud.id));
    assert.ok(fraud.snapshotSha256 && task.selectionBounds);
    const png = Buffer.from(await client.downloadAsset(fraud.snapshotSha256));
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
    const pointEnvelope = envelopeOf(pointTask);
    assert.deepEqual(
      [pointEnvelope.screenshotScope, pointEnvelope.pngSha256, pointEnvelope.selectedIds],
      ["board", names.snapshotSha256, []],
    );
    const html = await page.content();
    assert.ok(!html.includes(secret) && !html.includes(receiver.url.host));

    // An agent works over MCP, and the pin follows without a reload
    const agentTool = await connectAgent();
    const setStatus = (commentId: string, status: string) =>
      agentTool("update_comment", { boardId: checkout, commentId, status });
    await setStatus(fraud.id, "working");
    for (const target of [page, second]) {
      await until(
        async () => (await pinStatus(target, firstTask)) === "working",
        "the pin shows that an agent is working",
      );
    }
    await pin(page, firstTask).click();
    await card(page).getByText("Working").waitFor();
    await card(page).getByText(firstTask).waitFor();
    const thumbnail = card(page).getByRole("img", { name: "Screenshot for the AI" });
    await until(
      () => thumbnail.evaluate((el) => el instanceof HTMLImageElement && el.naturalWidth > 0),
      "the snapshot is visible",
    );
    const pinBox = await pin(page, firstTask).boundingBox();
    const cardBox = await card(page).boundingBox();
    assert.ok(pinBox && cardBox && cardBox.width <= 320 && cardBox.height < 500);
    assert.ok(Math.abs(cardBox.x - (pinBox.x + pinBox.width)) < 30, "the card is beside its pin");
    const discard = card(page).getByRole("button", { name: "Discard AI result" });
    assert.equal(await discard.count(), 0, "nothing to discard yet");
    await agentTool("add_comment", {
      boardId: checkout,
      threadId: fraud.threadId,
      author: "Drawing agent",
      body: "I added a Fraud check next to Payment and connected them.",
    });
    await card(page).getByText("Drawing agent", { exact: true }).waitFor();
    await card(page).getByText("I added a Fraud check next to Payment").waitFor();

    const agentFill = 0xffd8a8;
    const drawResult = async (id: string, resultOrigin: string) => {
      const drawn = agentBatchResult.parse(
        await agentTool("apply_board_operations", {
          boardId: checkout,
          idempotencyKey: `draw-${id}`,
          baseRevision: (await snapshot(checkout)).revision,
          operations: [
            {
              id,
              type: "box",
              x: payment.x - 320,
              y: payment.y - 6,
              width: 180,
              height: payment.height + 12,
              text: "Fraud check",
              origin: resultOrigin,
            },
            {
              id: `${id}-arrow`,
              type: "arrow",
              x: payment.x - 4,
              y: payment.y + payment.height / 2,
              points: [
                [0, 0],
                [-132, 0],
              ],
              startId: payment.id,
              endId: id,
              origin: resultOrigin,
            },
          ],
        }),
      );
      assert.ok(drawn.accepted.includes(id));
      await agentTool("apply_board_operations", {
        boardId: checkout,
        idempotencyKey: `color-${id}`,
        baseRevision: drawn.revision,
        operations: [{ id, type: "update", backgroundColor: "#ffd8a8", strokeColor: "#d9480f" }],
      });
      await until(() => painted(page, agentFill), "agent box painted live");
    };
    const withOrigin = async (value: string) =>
      (await snapshot(checkout)).elements.filter((el) => originOf(el) === value).length;
    assert.equal(await painted(page, agentFill), false);
    await drawResult("fraud-check", fraud.id);
    await setStatus(fraud.id, "done");
    for (const target of [page, second]) {
      await until(
        async () => (await pinStatus(target, firstTask)) === "done",
        "the pin shows that the work is done",
      );
    }
    await card(page).getByText("Done", { exact: true }).waitFor();
    await discard.waitFor();
    await setStatus(names.id, "working");
    await setStatus(calmer.id, "failed");
    await until(
      async () => (await pinStatus(page, elementTask)) === "failed",
      "the pin shows that the agent failed",
    );
    assert.deepEqual(pageLoads, [], "the agent's work appeared without a reload");
    await connected(page);
    await screenshot(page, "02-desktop-magic-pen");

    // One click removes the agent's work in every tab. A conflict reloads the board first
    let conflicts = 1;
    await page.route(`**${checkoutPath}/origins/**`, (route) =>
      conflicts-- > 0
        ? route.fulfill({ status: 409, json: { error: "Board revision changed" } })
        : route.continue(),
    );
    assert.ok((await withOrigin(fraud.id)) >= 2);
    const before = (await snapshot(checkout)).elements.length;
    const removed = await withOrigin(fraud.id);
    await discard.click();
    await discard.waitFor({ state: "hidden" });
    assert.equal(conflicts, -1, "the discard was sent again after the conflict");
    await page.unroute(`**${checkoutPath}/origins/**`);
    assert.equal(await withOrigin(fraud.id), 0);
    assert.equal((await snapshot(checkout)).elements.length, before - removed);
    for (const target of [page, second]) {
      await until(async () => !(await painted(target, agentFill)), "the result is gone live");
    }
    // Agents can also tag their work with the webhook that started it.
    await drawResult("fraud-again", task.deliveryId);
    await discard.waitFor();
    await discard.click();
    await discard.waitFor({ state: "hidden" });
    assert.equal(await withOrigin(task.deliveryId), 0);
    await until(async () => !(await painted(page, agentFill)), "the second result is gone");

    // A follow-up puts a finished task back into the queue
    const sentBefore = received.length;
    const writes: { method: string; body: Record<string, unknown> }[] = [];
    const commentWrites = (url: URL) => url.pathname.startsWith(`${checkoutPath}/comments`);
    await page.route(commentWrites, async (route) => {
      const method = route.request().method();
      if (method === "GET") return route.continue();
      writes.push({ method, body: route.request().postDataJSON() });
      if (writes.length > 1) return route.continue();
      // The server saves the follow-up, but its response never arrives.
      assert.equal((await route.fetch()).status(), 201);
      await route.fulfill({ status: 502, json: { error: "Bad gateway" } });
    });
    await card(page).getByLabel("Follow-up").fill("Put it above Payment instead.");
    await page.keyboard.press("Enter");
    await card(page).getByText("Bad gateway").waitFor();
    await card(page).getByText("Queued").waitFor();
    assert.equal(received.length, sentBefore);
    await card(page).getByLabel("Follow-up").press("Enter");
    await card(page).getByText("Bad gateway").waitFor({ state: "hidden" });
    await card(page).getByText("You", { exact: true }).waitFor();
    await until(() => received.length === sentBefore + 1, "the follow-up was sent");
    const followUp = (await commentsOf(checkout)).find(
      ({ body }) => body === "Put it above Payment instead.",
    );
    await page.unroute(commentWrites);
    assert.deepEqual(
      writes.map(({ method, body }) => [method, body.parentId]),
      [
        ["POST", fraud.id],
        ["POST", fraud.id],
      ],
      "one request adds the follow-up and reopens the task",
    );
    assert.equal(writes[0]?.body.reopen, true);
    assert.ok(writes[0]?.body.idempotencyKey);
    assert.equal(writes[0]?.body.idempotencyKey, writes[1]?.body.idempotencyKey);
    assert.equal(
      (await commentsOf(checkout)).filter(({ body }) => body === followUp?.body).length,
      1,
      "trying again doesn't repeat the follow-up",
    );
    assert.deepEqual(
      [followUp?.threadId, followUp?.kind, followUp?.status],
      [fraud.id, "note", "open"],
    );
    assert.ok(followUp?.snapshotSha256, "a follow-up shows the current board");
    assert.ok((await openTasks(checkout, agentTool)).some(({ id }) => id === fraud.id));
    await card(page).getByRole("button", { name: "Mark done" }).click();
    await card(page).getByText("Done", { exact: true }).waitFor();
    await card(page).getByRole("button", { name: "Reopen" }).click();
    await card(page).getByText("Queued").waitFor();
    await page.keyboard.press("Escape");
    await card(page).waitFor({ state: "hidden" });

    // A failed webhook is visible on the pin, and the task stays in the queue
    async function askBoard(body: string) {
      await queueButton(page).click();
      await page.getByLabel("Ask about the whole board").fill(body);
      await page.keyboard.press("Enter");
      await page.getByLabel("Ask about the whole board").waitFor({ state: "hidden" });
      return until(
        async () => (await commentsOf(checkout)).find((entry) => entry.body === body),
        `saved: ${body}`,
      );
    }
    async function openTask(body: string) {
      await queueButton(page).click();
      await page.locator(".task").filter({ hasText: body }).click();
      await card(page).getByText(body).waitFor();
    }
    receiverStatus = 503;
    const titles = await askBoard("Suggest a title for this board.");
    assert.deepEqual([titles.anchor.type, titles.kind], ["board", "ai_task"]);
    await until(
      async () => (await deliveriesOf(checkout))[0]?.status === "failed",
      "the webhook failed",
    );
    await openTask("Suggest a title for this board.");
    await card(page).getByText("Feedback target returned HTTP 503").waitFor();
    assert.equal((await commentsOf(checkout)).find(({ id }) => id === titles.id)?.status, "open");
    receiverStatus = 200;
    const failedCount = received.length;
    await card(page).getByRole("button", { name: "Retry" }).click();
    await until(async () => {
      const [latest] = await deliveriesOf(checkout);
      return latest?.status === "delivered" && latest.attempts === 2;
    }, "the retry was delivered");
    await card(page).locator(".delivery").waitFor({ state: "hidden" });
    assert.equal(received.length, failedCount + 1);
    assert.equal(received.at(-1), received.at(-2), "a retry sends the same message");
    await page.keyboard.press("Escape");

    // A lost response never sends a task twice, not even after a reload
    const keys: (string | undefined)[] = [];
    let lost = false;
    await page.route(`**${checkoutPath}/feedback`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      keys.push(sendFeedback.parse(route.request().postDataJSON()).idempotencyKey);
      if (lost) return route.continue();
      lost = true;
      // The server handles the request, but its response never arrives.
      assert.equal((await route.fetch()).status(), 200);
      await route.fulfill({ status: 502, json: { error: "Bad gateway" } });
    });
    const refund = await askBoard("Add a refund step.");
    await until(() => lost, "the response was lost");
    const sentOnce = received.length;
    pageLoads.length = 0;
    toScreen = await reopen(page, checkout);
    await openTask("Add a refund step.");
    await card(page).getByText("Delivery not confirmed.").waitFor();
    await card(page).getByRole("button", { name: "Retry" }).click();
    await until(() => keys.length === 2, "the task was sent again");
    await page.locator("button.pin[data-retry]").waitFor({ state: "hidden" });
    await page.waitForTimeout(300);
    assert.equal(await card(page).locator(".delivery").count(), 0);
    await page.unroute(`**${checkoutPath}/feedback`);
    assert.deepEqual(keys, [`task-${refund.id}`, `task-${refund.id}`]);
    assert.equal(received.length, sentOnce, "the webhook was not sent again");
    await page.keyboard.press("Escape");

    // A task that can't be saved keeps its text until it can
    await page.route(`**${checkoutPath}/comments`, (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 502, json: { error: "Bad gateway" } })
        : route.continue(),
    );
    await selectShape(page, checkout, "Cart", toScreen);
    await page.keyboard.press("Shift+M");
    await page.keyboard.type("Show the number of items.");
    await page.keyboard.press("Enter");
    const cartTask = "Show the number of items.";
    await until(async () => (await pinStatus(page, cartTask)) === "failed", "not saved");
    // The draft also survives a board switch.
    await switchTo(page, "Moodboard");
    assert.equal(await pins(page).count(), 0);
    await switchTo(page, "Checkout flow");
    await pin(page, cartTask).click();
    await card(page).getByText("Not saved").waitFor();
    await card(page).getByText("Bad gateway").waitFor();
    await page.unroute(`**${checkoutPath}/comments`);
    await card(page).getByRole("button", { name: "Try again" }).click();
    await until(async () => (await pinStatus(page, cartTask)) === "open", "saved later");
    assert.equal(
      (await commentsOf(checkout)).filter(({ body }) => body === cartTask).length,
      1,
      "the task was saved once",
    );

    // A pin outlives its element and stays where the element was
    toScreen = await reopen(page, checkout);
    await selectShape(page, checkout, "Cart", toScreen);
    const anchored = await pin(page, cartTask).boundingBox();
    await page.keyboard.press("Delete");
    await page.locator(".pin[data-orphaned]").waitFor();
    await second.locator(".pin[data-orphaned]").waitFor();
    const orphaned = await pin(page, cartTask).boundingBox();
    assert.ok(anchored && orphaned && Math.abs(anchored.y - orphaned.y) < 2);
    await pin(page, cartTask).click();
    await card(page).getByText("Element deleted").waitFor();
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Control+z");
    await page.locator(".pin[data-orphaned]").waitFor({ state: "hidden" });
    await card(page).getByRole("button", { name: "Delete", exact: true }).click();
    await card(page).getByText("Delete this task?").waitFor();
    await card(page).getByRole("button", { name: "Delete", exact: true }).click();
    await card(page).waitFor({ state: "hidden" });
    assert.ok(!(await commentsOf(checkout)).some(({ body }) => body === cartTask));
    await until(async () => (await pin(second, cartTask).count()) === 0, "deleted everywhere");

    // The queue finds each pin, and finished ones can be hidden
    await setStatus(names.id, "done");
    await until(async () => (await pinStatus(page, pointTask)) === "done", "names are done");
    await page.mouse.move(700, 450);
    await page.mouse.wheel(0, 3000);
    await queueButton(page).click();
    const queued = await page.locator(".task .task-body").allTextContents();
    assert.ok(queued.indexOf(firstTask) < queued.indexOf("Add a refund step."), "oldest first");
    assert.equal(queued.at(-1), pointTask, "finished tasks come last");
    await page.locator(".task").filter({ hasText: pointTask }).click();
    const focused = await pin(page, pointTask).boundingBox();
    assert.ok(focused && Math.abs(focused.x - 720) < 40 && Math.abs(focused.y - 450) < 60);
    assert.equal(await pin(page, pointTask).getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Escape");
    await queueButton(page).click();
    await page.getByLabel("Hide done pins").check();
    await pin(page, pointTask).waitFor({ state: "hidden" });
    assert.ok(await pin(page, elementTask).isVisible());
    await page.reload();
    await connected(page);
    await pin(page, firstTask).waitFor();
    assert.equal(await pin(page, pointTask).count(), 0, "a reload keeps finished pins hidden");
    await queueButton(page).click();
    await page.getByLabel("Hide done pins").uncheck();
    await pin(page, pointTask).waitFor();
    await page.keyboard.press("Escape");

    // Notes from earlier versions and from agents stay readable
    await client.addComment(checkout, {
      anchor: { type: "point", x: 300, y: 60 },
      author: "Reviewer",
      body: "Is the receipt in scope?",
    });
    await pin(page, "Note: Is the receipt in scope?").click();
    await card(page).getByRole("button", { name: "Resolve" }).click();
    await card(page).getByText("Resolved").waitFor();
    await page.keyboard.press("Escape");

    // A frame becomes a reference for agents
    const references = async () =>
      boardSummary.parse(await get(`${checkoutPath}/summary`)).referenceFrames;
    assert.deepEqual(await references(), []);
    toScreen = await reopen(page, checkout);
    await selectAt(page, toScreen(-440, 480));
    await page.getByRole("button", { name: "Use as reference" }).click();
    await until(async () => (await references())[0]?.role === "style", "style reference saved");
    const badge = (target: Page) => target.locator(".reference-badge");
    await badge(page).getByText("Style reference").waitFor();
    await badge(second).getByText("Style reference").waitFor();
    await page.getByLabel("Label", { exact: true }).fill("Warm and calm");
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await badge(page).getByText("Warm and calm").waitFor();
    const [reference] = await until(async () => {
      const found = await references();
      return found[0]?.label ? found : undefined;
    }, "label saved");
    assert.deepEqual(
      [reference?.id, reference?.role, reference?.label],
      ["inspiration", "style", "Warm and calm"],
    );
    await page.getByRole("button", { name: "Style reference" }).click();
    await page.getByRole("radio", { name: "Palette" }).check({ force: true });
    await until(async () => (await references())[0]?.role === "palette", "role changed");
    assert.equal((await references())[0]?.label, "Warm and calm", "the label stays");
    // A click on a role leaves the label first. Both happen before the next frame here.
    await page.getByLabel("Label", { exact: true }).fill("Grid and spacing");
    await page.getByRole("radio", { name: "Layout" }).evaluate((radio: HTMLInputElement) => {
      (document.activeElement as HTMLElement).blur();
      radio.click();
    });
    await until(async () => (await references())[0]?.role === "layout", "role changed again");
    assert.equal((await references())[0]?.label, "Grid and spacing", "both changes are saved");
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await until(async () => (await references()).length === 0, "reference removed");
    await badge(second).waitFor({ state: "hidden" });
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Control+z");
    await until(async () => (await references()).length === 1, "undo restores the reference");
    await connected(page);
    await second.close();

    // Commands and mentions complete plain text, with the keyboard alone
    const launch = await createBoard(page, "Launch plan", "Drawing engine");
    const launchPath = `/api/boards/${launch}`;
    const box = { type: "box" as const, frameId: "landing" };
    const launchBase = await client.applyBoardOperations(launch, {
      idempotencyKey: "launch",
      baseRevision: 0,
      operations: [
        { id: "landing", type: "frame", x: 0, y: 0, width: 420, height: 460, name: "Landing page" },
        { id: "hero", ...box, x: 24, y: 24, width: 372, height: 200, text: "Hero image" },
        { id: "claim", ...box, x: 24, y: 248, width: 372, height: 84, text: "One clear promise" },
        { id: "start", ...box, x: 24, y: 356, width: 180, height: 64, text: "Get started" },
        { id: "pricing", type: "frame", x: -380, y: 300, width: 300, height: 160, name: "Pricing" },
        {
          id: "mood",
          type: "frame",
          x: -380,
          y: 0,
          width: 300,
          height: 150,
          name: "Frame 3",
          ref: { role: "style", label: "Mood Board" },
        },
        ...colors.map((_, index) => ({
          id: `tone-${index}`,
          type: "ellipse" as const,
          x: -355 + index * 88,
          y: 38,
          width: 74,
          height: 74,
          frameId: "mood",
        })),
      ],
    });
    await client.applyBoardOperations(launch, {
      idempotencyKey: "launch-colors",
      baseRevision: launchBase.revision,
      operations: [
        ...colors.map((color, index) => ({ id: `tone-${index}`, color, stroke: color })),
        { id: "hero", color: "#ffe8cc", stroke: "#d9480f" },
        { id: "start", color: "#c3fae8", stroke: "#087f5b" },
      ].map(({ id, color, stroke }) => ({
        id,
        type: "update" as const,
        backgroundColor: color,
        strokeColor: stroke,
        fillStyle: "solid",
      })),
    });
    toScreen = await reopen(page, launch);
    const hero = await selectShape(page, launch, "Hero image", toScreen);
    await page.keyboard.press("Shift+M");
    await composer(page).getByText("Rectangle “Hero image”").waitFor();
    const launchPrompt = await prompt.elementHandle();
    assert.ok(launchPrompt);
    await page.keyboard.type("/");
    await suggestions(page).waitFor();
    assert.deepEqual(await options(page), ["/picture", "/style", "/mermaid", "/research"]);
    const listBox = await suggestions(page).boundingBox();
    const promptBox = await prompt.boundingBox();
    assert.ok(listBox && promptBox && listBox.y >= promptBox.y + promptBox.height, "below");
    await page.keyboard.press("ArrowUp");
    assert.deepEqual(await highlighted(page), ["/research"], "the highlight wraps");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    assert.deepEqual(await highlighted(page), ["/style"]);
    const option = suggestions(page).locator('[aria-selected="true"]');
    assert.equal(
      await prompt.getAttribute("aria-activedescendant"),
      await option.getAttribute("id"),
    );
    // Escape belongs to the list first, and the same text doesn't open it again.
    await page.keyboard.press("Escape");
    await suggestions(page).waitFor({ state: "hidden" });
    assert.ok(await composer(page).isVisible(), "Escape only closes the list");
    await page.keyboard.type("p");
    assert.equal(await suggestions(page).count(), 0);
    assert.equal(await prompt.inputValue(), "/p");
    await prompt.fill("");
    await page.keyboard.type("/p");
    await suggestions(page).waitFor();
    assert.deepEqual(await options(page), ["/picture"]);
    // An input method uses Enter and Escape for its own text.
    for (const key of ["Enter", "Escape"]) {
      for (const state of [{ isComposing: true }, { keyCode: 229 }]) {
        const untouched = await launchPrompt.evaluate(
          (el, init) =>
            el.dispatchEvent(
              new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }),
            ),
          { key, ...state },
        );
        assert.ok(untouched, `${key} belongs to the input method`);
        assert.ok(await suggestions(page).isVisible());
        assert.equal(await prompt.inputValue(), "/p");
      }
    }
    await page.keyboard.press("Enter");
    await suggestions(page).waitFor({ state: "hidden" });
    assert.equal(await prompt.inputValue(), "/picture ");
    assert.ok(await composer(page).isVisible(), "accepting doesn't send");
    await page.keyboard.type("Paint this like @");
    await suggestions(page).waitFor();
    assert.deepEqual(await options(page), ["Mood Board", "Landing page", "Pricing"]);
    await suggestions(page).getByText("style", { exact: true }).waitFor();
    await screenshot(page, "01-shortcuts-autocomplete");
    await page.keyboard.type("mood");
    assert.deepEqual(await options(page), ["Mood Board"]);
    await page.keyboard.press("Tab");
    await suggestions(page).waitFor({ state: "hidden" });
    assert.ok(await prompt.evaluate((el) => document.activeElement === el), "Tab stays here");
    await page.keyboard.type("for @LAND");
    await suggestions(page).getByText("Landing page").click();
    await page.keyboard.type("and /style or me@mood");
    assert.equal(await suggestions(page).count(), 0, "this is only text");
    const pictureTask =
      "/picture Paint this like @[Mood Board] for @[Landing page] and /style or me@mood";
    assert.equal(await prompt.inputValue(), pictureTask);
    // A command in front of finished text keeps all of it.
    await prompt.fill("make it blue");
    await page.keyboard.press("Home");
    await page.keyboard.type("/st");
    await page.keyboard.press("Enter");
    assert.equal(await prompt.inputValue(), "/style make it blue");
    await page.keyboard.type("now ");
    assert.equal(await prompt.inputValue(), "/style now make it blue", "the caret follows");
    assert.deepEqual(await commentsOf(launch), [], "nothing was sent so far");
    await prompt.fill(pictureTask);
    const beforePicture = received.length;
    await page.keyboard.press("Enter");
    await composer(page).waitFor({ state: "hidden" });
    await until(() => received.length === beforePicture + 1, "the picture task was sent");
    const [picture] = await commentsOf(launch);
    assert.ok(picture);
    assert.equal(picture.body, pictureTask, "the prompt is saved as plain text");
    assert.equal(picture.anchor.type === "element" && picture.anchor.elementId, hero.id);
    const pictureEnvelope = feedbackEnvelope.parse(JSON.parse(received.at(-1) ?? ""));
    assert.ok(pictureEnvelope.note.startsWith(`${pictureTask}\n\n`));
    assert.equal(pictureEnvelope.agent, null);
    assert.equal(receivedPaths.at(-1), "/");

    // The same list in the queue. Unknown commands are sent like any other text
    await queueButton(page).click();
    const boardPrompt = page.getByLabel("Ask about the whole board");
    await boardPrompt.click();
    await page.keyboard.type("/re");
    assert.deepEqual(await options(page), ["/research"]);
    await page.keyboard.press("Escape");
    assert.ok(await boardPrompt.isVisible(), "the queue stays open");
    await boardPrompt.fill("");
    await page.keyboard.type("/foo");
    assert.equal(await suggestions(page).count(), 0);
    await page.keyboard.press("Enter");
    await boardPrompt.waitFor({ state: "hidden" });
    await until(() => received.length === beforePicture + 2, "the unknown command was sent");
    const unknown = (await commentsOf(launch)).find(({ body }) => body === "/foo");
    assert.ok(unknown);
    await client.updateComment(launch, unknown.id, { status: "done" });

    // Agents register with a bearer token. The queue follows their binding live
    const register = async (id: string, body: Record<string, unknown>) => {
      const response = await fetch(`${origin}/api/agents/${id}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
    };
    const agentLink = `${origin}/healthz`;
    const planner = { name: "Landing page plan", group: "Studio", kind: "planner" };
    const reviewer = {
      ...{ name: "Visual review", group: "Studio", kind: "reviewer", ref: "session-7" },
      ...{ link: agentLink, targetId: "review-agent" },
    };
    await queueButton(page).click();
    await agentRow(page).getByText("1 queued").waitFor();
    assert.equal(await agentName(page), "Default agent");
    assert.equal(await agentRow(page).getByRole("link").count(), 0);
    const launchLoads: string[] = [];
    page.on("framenavigated", (frame) => launchLoads.push(frame.url()));
    const handoffs: Record<string, unknown>[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith(`${launchPath}/feedback`))
        handoffs.push(request.postDataJSON());
    });
    await register("planner", planner);
    await Bun.sleep(5);
    await register("reviewer", reviewer);
    await agentTool("attach_agent", { boardId: launch, id: "planner", ...planner });
    await until(async () => (await agentName(page)) === planner.name, "attached live");
    assert.equal(await agentRow(page).locator(".monogram").textContent(), "Pl");
    await agentRow(page).getByText("Studio").waitFor();
    planner.name = "Launch planning";
    await register("planner", planner);
    await until(async () => (await agentName(page)) === planner.name, "renamed live");
    await agentTool("detach_agent", { boardId: launch, expectedAgentId: "planner" });
    await until(async () => (await agentName(page)) === "Default agent", "detached live");
    await agentTool("attach_agent", { boardId: launch, id: "planner", ...planner });
    await until(async () => (await agentName(page)) === planner.name, "attached again");
    // Events aren't replayed, so a new connection loads what it missed.
    const gate = Promise.withResolvers<void>();
    const reconnecting = Promise.withResolvers<void>();
    await page.route(`**${launchPath}`, async (route) => {
      reconnecting.resolve();
      await gate.promise;
      await route.continue();
    });
    await dropConnection();
    await reconnecting.promise;
    await agentTool("detach_agent", { boardId: launch });
    gate.resolve();
    await until(async () => (await agentName(page)) === "Default agent", "caught up");
    await page.unroute(`**${launchPath}`);
    await connected(page);
    await agentTool("attach_agent", { boardId: launch, id: "planner", ...planner });
    await until(async () => (await agentName(page)) === planner.name, "attached once more");
    assert.deepEqual(handoffs, [], "only a switch in the browser hands tasks over");

    // The picker takes the place of the tasks
    const toggle = agentRow(page).getByRole("button", { name: "Change agent" });
    const agentList = page.getByRole("list", { name: "Agents" });
    const agentOption = (name: string) => agentList.getByRole("button", { name });
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    await agentOption("No agent").waitFor();
    assert.equal(await page.locator(".task").filter({ hasText: "/picture" }).count(), 0);
    assert.deepEqual(await agentList.locator(".task-body").allTextContents(), [
      planner.name,
      reviewer.name,
      "No agent",
    ]);
    assert.equal(await agentOption(planner.name).getAttribute("aria-pressed"), "true");
    await screenshot(page, "02-queue-agent-picker");
    await page.keyboard.press("Escape");
    await agentList.waitFor({ state: "hidden" });
    assert.ok(await agentRow(page).isVisible(), "Escape goes back to the tasks");
    assert.ok(await toggle.evaluate((el) => document.activeElement === el));

    // A new agent hears about the open task at its own target
    const beforeHandoff = received.length;
    await toggle.click();
    await agentOption(reviewer.name).click();
    await agentList.waitFor({ state: "hidden" });
    assert.equal(await agentName(page), reviewer.name);
    assert.ok(await toggle.evaluate((el) => document.activeElement === el));
    await page.locator(".task").filter({ hasText: "/picture" }).waitFor();
    assert.equal((await boards()).find(({ id }) => id === launch)?.agentId, "reviewer");
    await until(() => received.length === beforeHandoff + 1, "the handoff was sent");
    await page.waitForTimeout(300);
    assert.equal(received.length, beforeHandoff + 1, "one handoff for all tasks");
    assert.equal(handoffs.length, 1);
    assert.equal(sendFeedback.parse(handoffs[0]).targetId, "review-agent");
    assert.equal(sendFeedback.parse(handoffs[0]).expectedAgentId, "reviewer");
    assert.ok(!("idempotencyKey" in (handoffs[0] ?? {})));
    const handoff = feedbackEnvelope.parse(JSON.parse(received.at(-1) ?? ""));
    assert.equal(receivedPaths.at(-1), "/review");
    assert.deepEqual(handoff.agent, { id: "reviewer", name: reviewer.name, ref: reviewer.ref });
    assert.ok(handoff.note.includes(`1 open task:\n- ${picture.id}: ${pictureTask}`));
    assert.ok(!handoff.note.includes(unknown.id), "finished tasks aren't handed over");
    await agentRow(page).getByText("1 queued").waitFor();

    const session = agentRow(page).getByRole("link", { name: `Open ${reviewer.name}` });
    assert.deepEqual(
      [
        await session.getAttribute("href"),
        await session.getAttribute("target"),
        await session.getAttribute("rel"),
      ],
      [agentLink, "_blank", "noopener noreferrer"],
    );
    const [popup] = await Promise.all([context.waitForEvent("page"), session.click()]);
    await popup.waitForURL(agentLink);
    assert.equal(await popup.evaluate(() => window.opener), null);
    await popup.close();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false", "the link isn't the row");

    // New tasks use the agent's target too, and the composer shows who gets them
    await page.keyboard.press("Escape");
    await selectShape(page, launch, "Get started", toScreen);
    await page.keyboard.press("Shift+M");
    const mark = composer(page).getByRole("img", { name: reviewer.name });
    assert.equal(await mark.textContent(), "Re");
    assert.equal(await mark.getAttribute("title"), reviewer.name);
    const markBox = await mark.boundingBox();
    const headingBox = await composer(page).getByRole("heading").boundingBox();
    assert.ok(markBox && headingBox && markBox.x + markBox.width <= headingBox.x);
    assert.equal(await composer(page).getByRole("button", { name: "Change agent" }).count(), 0);
    await page.keyboard.type("Round these corners.");
    await page.keyboard.press("Enter");
    await until(() => received.length === beforeHandoff + 2, "sent to the agent's target");
    assert.equal(receivedPaths.at(-1), "/review");

    // A failure only shows up while the board has the agent that wasn't reached
    receiverStatus = 503;
    const subtitle = "Add a subtitle.";
    await selectShape(page, launch, "Get started", toScreen);
    await page.keyboard.press("Shift+M");
    await composer(page).waitFor();
    await page.keyboard.type(subtitle);
    await page.keyboard.press("Enter");
    const retry = agentRow(page).getByRole("button", { name: "Not reached. Try again" });
    const retryPins = page.locator("button.pin[data-retry]");
    const taskRetry = card(page).getByRole("button", { name: "Retry" });
    await queueButton(page).click();
    await retry.waitFor();
    await retryPins.waitFor();
    await agentTool("attach_agent", { boardId: launch, id: "planner", ...planner });
    await agentRow(page).getByText("3 queued").waitFor();
    assert.equal(await retry.count(), 0);
    await retryPins.waitFor({ state: "hidden" });
    await page.locator(".task").filter({ hasText: subtitle }).click();
    await card(page).getByText(subtitle).waitFor();
    assert.equal(await taskRetry.count(), 0, "another agent's delivery can't be retried");
    await agentTool("attach_agent", { boardId: launch, id: "reviewer", ...reviewer });
    await taskRetry.waitFor();
    await retryPins.waitFor();
    await page.keyboard.press("Escape");

    // A failed handoff says so in the row, and a click sends it again
    await queueButton(page).click();
    await retry.waitFor();
    await toggle.click();
    await agentOption(planner.name).click();
    await until(async () => (await agentName(page)) === planner.name, "handed over");
    await retry.waitFor();
    await retryPins.waitFor({ state: "hidden" });
    assert.equal(receivedPaths.at(-1), "/", "without a target of its own, the first one is used");
    assert.match((await retry.getAttribute("title")) ?? "", /HTTP 503/);
    receiverStatus = 200;
    const beforeRetry = received.length;
    await retry.click();
    await agentRow(page).getByText("3 queued").waitFor();
    await until(() => received.length === beforeRetry + 1, "the handoff was sent again");
    assert.equal(received.at(-1), received.at(-2), "a retry sends the same handoff");
    await client.updateComment(launch, picture.id, { status: "working" });
    await agentRow(page).getByText("Working").waitFor();
    for (const { id } of await commentsOf(launch)) {
      await client.updateComment(launch, id, { status: "done" });
    }
    await until(async () => (await agentRow(page).locator(".agent-work").count()) === 0, "idle");

    // Without an agent or without open tasks, nobody has to be told
    await toggle.click();
    await agentOption(reviewer.name).click();
    await until(async () => (await agentName(page)) === reviewer.name, "switched back");
    await toggle.click();
    await agentOption("No agent").click();
    await until(async () => (await agentName(page)) === "Default agent", "no agent");
    await page.waitForTimeout(300);
    assert.equal(received.length, beforeRetry + 1);
    assert.deepEqual(launchLoads, [], "all of this without a reload");
    await page.keyboard.press("Escape");

    // With a single target there is nothing to choose, and saving keeps the board's target
    const target = async () => (await boards()).find(({ id }) => id === checkout)?.feedbackTargetId;
    assert.equal(await target(), "drawing-agent");
    const targetsPath = "**/api/feedback-targets";
    await page.route(targetsPath, (route) =>
      route.fulfill({ json: [{ id: "review-agent", name: "Review agent", format: "json" }] }),
    );
    await openBoards(page);
    await boardAction(page, "Checkout flow", "Board settings…");
    await until(
      async () => (await settings.getByLabel("Default agent target").count()) === 0,
      "no choice with one target",
    );
    await settings.getByLabel("Description").fill("Payment and receipt");
    await settings.getByRole("button", { name: "Save" }).click();
    await settings.waitFor({ state: "hidden" });
    assert.equal(await target(), "drawing-agent", "a hidden choice changes nothing");
    await page.unroute(targetsPath);
    await page.keyboard.press("Escape");

    // Personal library: empty at first, then shared through the server
    const libraryItems = async () => libraryListResponse.parse(await get("/api/library")).items;
    const photo = await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 480;
      canvas.height = 320;
      const paint = canvas.getContext("2d");
      if (!paint) throw new Error("Missing 2D context");
      const shapes: [string, () => void][] = [
        ["#f8e3c4", () => paint.rect(0, 0, 480, 320)],
        ["#e8744f", () => paint.arc(340, 120, 56, 0, 7)],
        ["#3d7068", () => paint.ellipse(130, 330, 260, 130, 0, 0, 7)],
        ["#234e52", () => paint.ellipse(400, 350, 240, 110, 0, 0, 7)],
      ];
      for (const [color, path] of shapes) {
        paint.fillStyle = color;
        paint.beginPath();
        path();
        paint.fill();
      }
      return canvas.toDataURL().split(",")[1] ?? "";
    });
    const { sha256: photoId } = await client.uploadAsset(Buffer.from(photo, "base64"));
    const kit = await createBoard(page, "Interface kit", "Studio");
    const style = (id: string, backgroundColor: string, strokeColor: string) =>
      ({ id, type: "update", backgroundColor, strokeColor, fillStyle: "solid" }) as const;
    const kitBase = await client.applyBoardOperations(kit, {
      idempotencyKey: "kit",
      baseRevision: 0,
      operations: [
        { id: "cta", type: "box", x: 0, y: 0, width: 180, height: 60, text: "Get started" },
        { id: "photo", type: "image", x: 300, y: 0, width: 240, height: 160, fileId: photoId },
        { id: "start", type: "ellipse", x: 0, y: 260, width: 120, height: 80, text: "Start" },
        { id: "check", type: "diamond", x: 220, y: 240, width: 160, height: 120, text: "Valid?" },
        {
          id: "next",
          type: "arrow",
          x: 124,
          y: 300,
          points: [
            [0, 0],
            [92, 0],
          ],
          startId: "start",
          endId: "check",
        },
        { id: "panel", type: "frame", x: 620, y: 0, width: 220, height: 360, name: "Card" },
        { id: "head", type: "box", x: 640, y: 20, width: 180, height: 120, frameId: "panel" },
        {
          id: "buy",
          type: "box",
          x: 640,
          y: 290,
          width: 180,
          height: 50,
          text: "Buy",
          frameId: "panel",
        },
      ],
    });
    await client.applyBoardOperations(kit, {
      idempotencyKey: "kit-colors",
      baseRevision: kitBase.revision,
      operations: [
        style("cta", "#a5d8ff", "#1971c2"),
        style("start", "#b2f2bb", "#2f9e44"),
        style("check", "#ffec99", "#f08c00"),
        style("head", "#ffd8a8", "#e8590c"),
        style("buy", "#d0bfff", "#6741d9"),
      ],
    });
    toScreen = await reopen(page, kit);
    const libraryButton = page.getByRole("button", { name: "Library", exact: true });
    await libraryButton.click();
    await library(page).getByText("Nothing saved yet").waitFor();
    assert.deepEqual(await libraryItems(), [], "no prepared items");
    const saveSelection = library(page).getByRole("button", { name: "Save selection" });
    assert.ok(await saveSelection.isDisabled());
    async function saveItem(name: string, category: string, ...points: [number, number][]) {
      await page.locator(".excalidraw").focus();
      await page.keyboard.press("Escape");
      await page.keyboard.press("v");
      for (const [index, [x, y]] of points.entries()) {
        const point = toScreen(x, y);
        if (index) await page.keyboard.down("Shift");
        await page.mouse.click(point.x, point.y);
        await page.keyboard.up("Shift");
      }
      await saveSelection.click();
      const form = library(page);
      await form.getByLabel("Name", { exact: true }).fill(name);
      await form.getByLabel("Category", { exact: true }).fill(category);
      await form.getByRole("button", { name: "Save", exact: true }).click();
      await insertButton(name).waitFor();
    }
    const insertButton = (name: string) =>
      library(page).getByRole("button", { name: `Insert ${name}` });
    const kitBefore = (await snapshot(kit)).elements;
    await saveItem("Decision", "Flows", [10, 300], [300, 260], [170, 300]);
    await saveItem("Product card", "Interface", [620, 200]);
    await saveItem("Button with photo", "Interface", [10, 10], [420, 80]);
    await saveItem("Main button", "Interface", [10, 10]);
    assert.deepEqual((await snapshot(kit)).elements, kitBefore, "saving changes nothing");
    const items = await libraryItems();
    const itemOf = (name: string) => {
      const found = items.find((entry) => entry.name === name);
      assert.ok(found, name);
      return found;
    };
    const types = (name: string) =>
      itemOf(name)
        .elements.map(({ type }) => type)
        .sort();
    assert.deepEqual(types("Main button"), ["rectangle", "text"]);
    assert.deepEqual(types("Button with photo"), ["image", "rectangle", "text"]);
    assert.deepEqual(types("Decision"), ["arrow", "diamond", "ellipse", "text", "text"]);
    assert.equal(types("Product card").length, 4, "a frame keeps its contents");
    for (const { elements } of items) {
      assert.equal(Math.round(Math.min(...elements.map(({ x = 0 }) => x))), 0);
      assert.equal(Math.round(Math.min(...elements.map(({ y = 0 }) => y))), 0);
    }

    // Another board, after a reload: search, filter, insert, undo
    toScreen = await reopen(page, mockups);
    await libraryButton.click();
    await library(page).getByLabel("Search library").fill("photo");
    await insertButton("Decision").waitFor({ state: "hidden" });
    await insertButton("Button with photo").waitFor();
    await library(page).getByLabel("Search library").fill("");
    await insertButton("Decision").waitFor();
    await library(page).getByRole("button", { name: "Flows", exact: true }).click();
    await insertButton("Main button").waitFor({ state: "hidden" });
    await insertButton("Decision").waitFor();
    await library(page).getByRole("button", { name: "All", exact: true }).click();
    await insertButton("Main button").waitFor();
    await until(
      async () => (await library(page).locator(".library-preview svg").count()) === 4,
      "every item has a drawn preview",
    );
    assert.equal(await library(page).locator(".library-preview svg image").count(), 1);

    const mockupIds = new Set((await snapshot(mockups)).elements.map(({ id }) => id));
    async function insert(name: string) {
      const known = new Set((await snapshot(mockups)).elements.map(({ id }) => id));
      const { elements } = itemOf(name);
      await insertButton(name).click();
      return until(async () => {
        const added = (await snapshot(mockups)).elements.filter(({ id }) => !known.has(id));
        return added.length === elements.length ? added : undefined;
      }, `${name} reached the server`);
    }
    const withPhoto = await insert("Button with photo");
    const image = withPhoto.find(({ type }) => type === "image");
    assert.equal(image?.fileId, photoId);
    const left = Math.min(...withPhoto.map(({ x = 0 }) => x));
    const right = Math.max(...withPhoto.map(({ x = 0, width = 0 }) => x + width));
    const center = toScreen((left + right) / 2, 0).x;
    assert.ok(Math.abs(center - 720) < 2, "inserted in the middle of the window");
    await until(() => painted(page, 0xe8744f), "the inserted image is loaded and painted");
    const decisions = [await insert("Decision"), await insert("Decision")];
    for (const decision of decisions) {
      const byId = new Map(decision.map((el) => [el.id, el]));
      const arrow = decision.find(({ type }) => type === "arrow");
      assert.equal(byId.get(arrow?.startBinding?.elementId ?? "")?.type, "ellipse");
      assert.equal(byId.get(arrow?.endBinding?.elementId ?? "")?.type, "diamond");
      for (const el of decision) {
        if (el.type === "text") assert.ok(byId.has(el.containerId ?? ""), "label keeps its shape");
        for (const bound of el.boundElements ?? []) assert.ok(byId.has(bound.id));
      }
    }
    const framed = await insert("Product card");
    const frame = framed.find(({ type }) => type === "frame");
    assert.equal(framed.filter(({ frameId }) => frameId === frame?.id).length, 3);
    const inserted = [withPhoto, ...decisions, framed].flat();
    assert.equal(new Set(inserted.map(({ id }) => id)).size, inserted.length);
    await connected(page);
    assert.equal(await page.locator(".message").count(), 0, "every inserted element was accepted");
    for (const step of [framed, ...[...decisions].reverse()]) {
      await page.locator(".excalidraw").focus();
      await page.keyboard.press("Control+z");
      const ids = new Set(step.map(({ id }) => id));
      await until(
        async () => !(await snapshot(mockups)).elements.some(({ id }) => ids.has(id)),
        "one undo removes one insertion",
      );
    }
    await page.keyboard.press("Escape");
    await connected(page);
    assert.ok(
      (await snapshot(mockups)).elements.some(({ id }) => mockupIds.has(id)),
      "undo keeps older elements",
    );
    await reopen(page, kit);
    await libraryButton.click();
    await until(
      async () => (await library(page).locator(".library-preview svg").count()) === 4,
      "previews after a reload",
    );
    await page.locator(".excalidraw").focus();
    await screenshot(page, "03-desktop-my-library");

    await library(page).locator(".library-item").filter({ hasText: "Main button" }).first().hover();
    await library(page).getByRole("button", { name: "Actions for Main button" }).click();
    await page.getByRole("button", { name: "Rename or move" }).locator("visible=true").click();
    await library(page).getByLabel("Name", { exact: true }).fill("Call to action");
    await library(page).getByLabel("Category", { exact: true }).fill("Buttons");
    await library(page).getByRole("button", { name: "Save", exact: true }).click();
    await insertButton("Call to action").waitFor();
    await library(page).getByRole("button", { name: "Buttons", exact: true }).click();
    await insertButton("Decision").waitFor({ state: "hidden" });
    assert.deepEqual(
      (await libraryItems()).filter(({ category }) => category === "Buttons").map((i) => i.name),
      ["Call to action"],
    );
    await library(page).getByRole("button", { name: "Actions for Call to action" }).click();
    await page.getByRole("button", { name: "Delete…" }).locator("visible=true").click();
    await library(page).getByRole("button", { name: "Delete", exact: true }).click();
    await insertButton("Call to action").waitFor({ state: "hidden" });
    // The filter of an empty category would hide everything else.
    await insertButton("Decision").waitFor();
    assert.equal((await libraryItems()).length, 3);
    const closeLibrary = library(page).getByRole("button", { name: "Close library" });
    await closeLibrary.click();
    await library(page).waitFor({ state: "hidden" });

    // Large items make pages shorter than requested, and linked shapes insert like any other
    const linkedItem = await client.createLibraryItem({
      name: "Linked button",
      elements: itemOf("Main button").elements.map((el) => ({ ...el, link: `${origin}/linked` })),
    });
    const shortPages = /\/api\/library\?/;
    const offsets: (string | null)[] = [];
    await page.route(shortPages, (route) => {
      const url = new URL(route.request().url());
      offsets.push(url.searchParams.get("offset"));
      url.searchParams.set("limit", "2");
      return route.continue({ url: url.href });
    });
    await libraryButton.click();
    await insertButton("Linked button").waitFor();
    const cards = library(page).locator(".library-item");
    assert.equal(await cards.count(), 2);
    const showMore = library(page).getByRole("button", { name: "Show more" });
    await showMore.click();
    await showMore.waitFor({ state: "hidden" });
    assert.equal(await cards.count(), 4);
    assert.equal(offsets.at(-1), "2", "the next page starts where the server stopped");
    await page.unroute(shortPages);

    const linkedPreview = insertButton("Linked button").locator(".library-preview");
    await linkedPreview.locator("svg").waitFor();
    assert.ok((await linkedPreview.locator("svg path").count()) > 0, "the linked shape is drawn");
    assert.equal(await linkedPreview.locator("a").count(), 0);
    assert.equal(
      await linkedPreview.evaluate((preview) => getComputedStyle(preview).pointerEvents),
      "none",
    );
    const boardUrl = page.url();
    const openPages = context.pages().length;
    const kitCount = (await snapshot(kit)).elements.length;
    const previewBox = await linkedPreview.boundingBox();
    assert.ok(previewBox);
    // A plain click at this position hits whatever is on top there.
    await page.mouse.click(
      previewBox.x + previewBox.width / 2,
      previewBox.y + previewBox.height / 2,
    );
    await until(
      async () => (await snapshot(kit)).elements.length === kitCount + linkedItem.elements.length,
      "the linked item was inserted",
    );
    assert.equal(page.url(), boardUrl);
    assert.equal(context.pages().length, openPages);
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Control+z");
    await until(
      async () => (await snapshot(kit)).elements.length === kitCount,
      "undo removes the linked item",
    );
    await client.deleteLibraryItem(linkedItem.id);
    await closeLibrary.click();
    await library(page).waitFor({ state: "hidden" });

    // Our controls never cover Excalidraw's, at any size
    async function checkLayout(target: Page, width: number, height: number) {
      await target.setViewportSize({ width, height });
      await target.reload();
      await connected(target);
      await target.waitForTimeout(400);
      const names = [".main-menu-trigger", ".switcher", ".App-toolbar:has(input)", ".tools"];
      names.push(".mobile-misc-tools-container", ".undo-redo-buttons", ".App-bottom-bar .Island");
      const found: { name: string; x: number; y: number; width: number; height: number }[] = [];
      for (const name of names) {
        const box = await target
          .locator(name)
          .first()
          .boundingBox({ timeout: 100 })
          .catch(() => null);
        if (box?.width) found.push({ name, ...box });
      }
      const size = `${width}×${height}`;
      for (const [index, a] of found.entries()) {
        assert.ok(a.x >= 0 && a.x + a.width <= width, `${a.name} fits at ${size}`);
        assert.ok(a.y >= 0 && a.y + a.height <= height, `${a.name} fits at ${size}`);
        for (const b of found.slice(index + 1)) {
          if (a.name === ".main-menu-trigger" && b.name.startsWith(".App-bottom-bar")) continue;
          const apart =
            a.x + a.width <= b.x ||
            b.x + b.width <= a.x ||
            a.y + a.height <= b.y ||
            b.y + b.height <= a.y;
          assert.ok(apart, `${a.name} and ${b.name} don't overlap at ${size}`);
        }
      }
      for (const name of [".switcher", ".tools", ".main-menu-trigger"]) {
        assert.ok(
          found.some((entry) => entry.name === name),
          `${name} is visible at ${size}`,
        );
      }
    }
    for (const [width, height] of [
      [1920, 1080],
      [1280, 720],
      [1024, 768],
      [900, 700],
      [820, 700],
      [740, 700],
    ] as const) {
      await checkLayout(page, width, height);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // Phones
    const phone = await context.newPage();
    watch(phone);
    await phone.goto(`${origin}/boards/${checkout}`);
    await checkLayout(phone, 844, 390);
    await checkLayout(phone, 390, 844);
    const fits = async (target: ReturnType<typeof card>) => {
      await phone.waitForTimeout(250);
      const box = await target.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 390);
      assert.ok(box.y >= 108 && box.y + box.height <= 780, "clear of the toolbars");
      assert.ok(
        await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        "no horizontal overflow",
      );
    };
    await screenshot(phone, "04-mobile-clean");
    await pin(phone, firstTask).click();
    await fits(card(phone));
    await phone.keyboard.press("Escape");
    await queueButton(phone).click();
    await phone.getByLabel("Ask about the whole board").waitFor();
    await fits(phone.locator(".queue"));
    await phone.keyboard.press("Escape");
    await phone.getByRole("button", { name: "Magic Pen" }).click();
    await phone.getByText("Choose where the AI should work").waitFor();
    await phone.mouse.click(200, 640);
    await fits(composer(phone));
    await phone.getByLabel("Task for the AI").fill("Check this on a phone.");
    await phone.getByRole("button", { name: "Add to queue" }).click();
    await until(
      async () => (await pinStatus(phone, "Check this on a phone.")) === "open",
      "a task from a phone",
    );
    await phone.getByRole("button", { name: "Library", exact: true }).click();
    await fits(library(phone));
    await library(phone).getByRole("button", { name: "Insert Decision" }).click();
    await library(phone).waitFor({ state: "hidden" });
    await phone.keyboard.press("Control+z");
    await connected(phone);
    await openBoards(phone);
    await fits(sidebar(phone));
    await switchTo(phone, "Moodboard");
    await phone.close();

    // An expired session keeps the open task and its text
    toScreen = await reopen(page, mockups);
    await selectAt(page, toScreen(0, 0));
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+M");
    await page.mouse.click(500, 600);
    await page.keyboard.type("Keep this text");
    const cookies = await context.cookies();
    await context.clearCookies();
    await page.keyboard.press("Enter");
    const access = page.getByRole("dialog", { name: "Board access token" });
    await access.waitFor();
    await access.getByLabel("Board access token").fill(token);
    await access.getByRole("button", { name: "Sign In" }).click();
    await access.waitFor({ state: "hidden" });
    assert.ok(cookies.length);
    await connected(page);
    await pin(page, "Not saved: Keep this text").click();
    await card(page).getByText("Sign in, then try again.").waitFor();
    await card(page).getByRole("button", { name: "Try again" }).click();
    await until(
      async () => (await pinStatus(page, "Keep this text")) === "open",
      "the task was saved after signing in",
    );

    await switchTo(page, "Moodboard");
    await page.locator(".excalidraw").focus();
    await page.keyboard.press("Shift+I");
    await page.getByText("Click canvas to set insertion mark").waitFor();
    await page.mouse.click(400, 400);
    await page.locator(".insertion-mark").waitFor();
    // A solid 480 × 320 AVIF exercises the collector's transcode path.
    const avif =
      "AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAAA5waXRtAAAAAAABAAAAImlsb2MAAAAAREAAAQABAAAAAAD6AAEAAAAAAAAAQwAAACNpaW5mAAAAAAABAAAAFWluZmUCAAAAAAEAAGF2MDEAAAAAVmlwcnAAAAA4aXBjbwAAAAxhdjFDgUFsAAAAABRpc3BlAAAAAAAAAeAAAAFAAAAAEHBpeGkAAAAAAwwMDAAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAABLbWRhdBIACgpYYjvz9jQENBuEMjMQYABBBBEAtFTLAHNrt9HshmCl2TFvaFeD8/Xn3XzEeHS2eiv/p2j3ggwqVmm7vLWedHg=";
    const [imported, transcoded] = await page.evaluate(
      async ({ photo, avif }) => {
        const channel = "whiteboard-collector-v1";
        function exchange(type: string, expected: string, payload = {}) {
          const requestId = crypto.randomUUID();
          return new Promise<Record<string, unknown>>((resolve, reject) => {
            const controller = new AbortController();
            const timer = setTimeout(() => {
              controller.abort();
              reject(new Error(`No ${expected} from the collector bridge`));
            }, 5000);
            window.addEventListener(
              "message",
              (event) => {
                const data = event.data;
                if (
                  event.origin !== location.origin ||
                  event.source !== window ||
                  data?.channel !== channel ||
                  data.type !== expected ||
                  data.requestId !== requestId
                )
                  return;
                clearTimeout(timer);
                controller.abort();
                resolve(data);
              },
              { signal: controller.signal },
            );
            window.postMessage({ ...payload, channel, type, requestId }, location.origin);
          });
        }
        const ready = await exchange("ping", "pong");
        if (ready.hasInsertionMark !== true) throw new Error("Collector did not see the mark");
        const collect = (base64: string, mimeType: string) =>
          exchange("import-image", "import-result", {
            bytes: Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0)),
            mimeType,
            maxEdge: 1600,
            sourceUrl: "https://example.test/collector-image",
          });
        return [await collect(photo, "image/png"), await collect(avif, "image/avif")] as const;
      },
      { photo, avif },
    );
    const collected = (elementId: unknown) =>
      snapshot(moodboard).then(({ elements }) => elements.find(({ id }) => id === elementId));
    for (const result of [imported, transcoded]) {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.boardId, moodboard);
    }
    const insertedImage = await until(() => collected(imported.elementId), "collector image saved");
    const convertedImage = await until(() => collected(transcoded.elementId), "AVIF import saved");
    assert.equal(insertedImage.type, "image");
    assert.equal(insertedImage.width, 420);
    assert.equal(convertedImage.type, "image");
    assert.equal(convertedImage.width, 420);
    const convertedAsset = await context.request.get(
      `${origin}/api/assets/${convertedImage.fileId}`,
    );
    assert.equal(convertedAsset.status(), 200);
    assert.equal(convertedAsset.headers()["content-type"], "image/webp");
    await page.reload();
    await connected(page);
    await until(() => painted(page, 0xe8744f), "the imported image is painted after reload");
    assert.deepEqual(await collected(imported.elementId), insertedImage);
    assert.deepEqual(await collected(transcoded.elementId), convertedImage);
    await screenshot(page, "05-desktop-collected-image");

    // Deleting an open board, and deleting a project that still has boards
    const viewer = await context.newPage();
    watch(viewer);
    await viewer.goto(`${origin}/boards/${architecture}`);
    await connected(viewer);
    await switchTo(page, "Sync architecture");
    await boardAction(page, "Sync architecture", "Delete…");
    await dialog(page, "Delete “Sync architecture”?")
      .getByRole("button", { name: "Delete board" })
      .click();
    await until(() => boardOf(page) === "default", "left the deleted board");
    await viewer.getByRole("heading", { name: "This board isn't available" }).waitFor();
    await title(viewer, "Board not found").waitFor();
    assert.ok(await viewer.getByRole("button", { name: "Magic Pen" }).isDisabled());
    await screenshot(viewer, "extra-board-missing");
    await viewer.getByRole("button", { name: "Open the default board" }).click();
    await connected(viewer);
    await openBoards(page);
    await sidebar(page).getByRole("button", { name: "Actions for project Studio" }).click();
    await page.getByRole("button", { name: "Delete…" }).locator("visible=true").click();
    const removeProject = dialog(page, "Delete “Studio”?");
    await removeProject.getByText("3 boards will move to “Default”.").waitFor();
    await removeProject.getByRole("button", { name: "Delete project" }).click();
    await removeProject.waitFor({ state: "hidden" });
    const remaining = project.array().parse(await get("/api/projects"));
    assert.ok(!remaining.some(({ id }) => id === studio.id));
    assert.equal(remaining.find(({ id }) => id === engine.id)?.parentId, null);
    assert.equal((await boards()).find(({ id }) => id === moodboard)?.projectId, "default");

    assert.deepEqual([...external], [], "no external requests");
    assert.deepEqual(problems, []);
    console.log(
      "Chromium passed the minimal chrome, projects and guarded board switches, Magic Pen tasks with and without a webhook, live agent work over MCP with discard, reference frames, prompt shortcuts, agent bindings with handoffs, the personal library, copied board links, image collection, microphone visibility, and all layouts.",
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
  await quiet.stop();
  await receiver.stop(true);
  await rm(directory, { recursive: true, force: true });
  await rm(quietDirectory, { recursive: true, force: true });
}
