import { allowsCredentialedRetry } from "./image-origin.js";
import {
  channel,
  clampCropRect,
  clampMoodboardMaxEdge,
  defaults,
  encodeBase64,
  normalizeOrigin,
} from "./shared.js";

const imageLimit = 15 * 1024 * 1024;
const menuId = "whiteboard-send-image";
const windowTasks = new Map();
const windowKey = (windowId) => `window:${windowId}`;

function inWindow(windowId, task) {
  const operation = (windowTasks.get(windowId) ?? Promise.resolve()).catch(() => {}).then(task);
  windowTasks.set(windowId, operation);
  return operation.finally(() => {
    if (windowTasks.get(windowId) === operation) windowTasks.delete(windowId);
  });
}

async function windowState(windowId) {
  const key = windowKey(windowId);
  const stored = await chrome.storage.session.get(key);
  return stored[key] ?? { boardMode: false };
}

function saveWindow(windowId, state) {
  return chrome.storage.session.set({ [windowKey(windowId)]: state });
}

function settings() {
  return chrome.storage.local.get(defaults);
}

function isBoard(tab, origin) {
  return normalizeOrigin(tab.url) === origin;
}

async function inject(tabId, file) {
  await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
}

async function updateTab(tab, state, origin) {
  const tabId = tab.id;
  await chrome.action.setBadgeText({ tabId, text: state.boardMode ? "ON" : "" }).catch(() => {});
  if (state.boardMode && normalizeOrigin(tab.url) && !isBoard(tab, origin)) {
    try {
      await inject(tabId, "content-source.js");
      await chrome.tabs.sendMessage(tabId, { type: "board-mode", boardMode: true }, { frameId: 0 });
      return;
    } catch {
      // Chrome denies injection on restricted pages and tabs without a grant.
    }
  }
  await chrome.tabs
    .sendMessage(tabId, { type: "board-mode", boardMode: false }, { frameId: 0 })
    .catch(() => {});
}

async function setBoardMode(windowId, enabled, activeTab) {
  const state = await windowState(windowId);
  state.boardMode = enabled ?? !state.boardMode;
  const { whiteboardOrigin } = await settings();
  if (normalizeOrigin(activeTab?.url) && !isBoard(activeTab, whiteboardOrigin)) {
    state.lastSourceTab = activeTab.id;
  }
  await saveWindow(windowId, state);
  const tabs = await chrome.tabs.query({ windowId });
  await Promise.all(tabs.map((tab) => updateTab(tab, state, whiteboardOrigin)));
  return { ok: true, boardMode: state.boardMode };
}

function refreshTab(tab, remember = false) {
  return inWindow(tab.windowId, async () => {
    const current = await chrome.tabs.get(tab.id).catch(() => null);
    if (!current || current.windowId !== tab.windowId) return;
    const state = await windowState(current.windowId);
    const { whiteboardOrigin } = await settings();
    if (
      remember &&
      current.active &&
      normalizeOrigin(current.url) &&
      !isBoard(current, whiteboardOrigin) &&
      state.lastSourceTab !== current.id
    ) {
      state.lastSourceTab = current.id;
      await saveWindow(current.windowId, state);
    }
    await updateTab(current, state, whiteboardOrigin);
  });
}

async function refreshWindows() {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((tab) => refreshTab(tab, true)));
}

function run(task) {
  void task.catch((error) => console.warn("Whiteboard Collector", error.message));
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: menuId,
      title: "Send image to Whiteboard",
      contexts: ["image"],
    });
  });
  run(chrome.action.setBadgeBackgroundColor({ color: "#6965db" }));
});
chrome.runtime.onStartup.addListener(() => {
  run(chrome.action.setBadgeBackgroundColor({ color: "#6965db" }));
});
chrome.windows.onRemoved.addListener((windowId) => {
  run(inWindow(windowId, () => chrome.storage.session.remove(windowKey(windowId))));
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
  run(chrome.tabs.get(tabId).then((tab) => refreshTab(tab, true)));
});
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (change.status === "complete") run(refreshTab(tab, true));
});
chrome.tabs.onAttached.addListener((tabId) => {
  run(chrome.tabs.get(tabId).then((tab) => refreshTab(tab, true)));
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.whiteboardOrigin) run(refreshWindows());
});
chrome.permissions.onAdded.addListener(() => run(refreshWindows()));
chrome.permissions.onRemoved.addListener(() => run(refreshWindows()));

async function boardCandidates(origin, windowId, sameWindow = false) {
  const tabs = await chrome.tabs.query(sameWindow ? { windowId } : {});
  const rank = (tab) => (tab.windowId === windowId ? 0 : 2) + (tab.active ? 0 : 1);
  return tabs
    .filter((tab) => tab.id !== undefined && isBoard(tab, origin) && !tab.discarded)
    .sort((a, b) => rank(a) - rank(b));
}

async function probeBoard(targetOrigin, windowId) {
  const candidates = await boardCandidates(targetOrigin, windowId);
  for (const board of candidates) {
    const requestId = crypto.randomUUID();
    try {
      await inject(board.id, "content-bridge.js");
      const reply = await chrome.tabs.sendMessage(
        board.id,
        { channel, type: "ping", requestId, targetOrigin },
        { frameId: 0 },
      );
      if (
        reply?.channel === channel &&
        reply.type === "pong" &&
        reply.requestId === requestId &&
        typeof reply.boardId === "string" &&
        reply.boardId.length > 0
      ) {
        return { tab: board, boardId: reply.boardId };
      }
    } catch {
      // The tab may have closed, navigated, or lost its permission during the probe.
    }
  }
}

async function switchToBoard(tab) {
  const { whiteboardOrigin } = await settings();
  if (isBoard(tab, whiteboardOrigin)) {
    const state = await windowState(tab.windowId);
    const source =
      state.lastSourceTab === undefined
        ? null
        : await chrome.tabs.get(state.lastSourceTab).catch(() => null);
    if (
      source?.windowId === tab.windowId &&
      normalizeOrigin(source.url) &&
      !isBoard(source, whiteboardOrigin)
    ) {
      await chrome.tabs.update(source.id, { active: true });
    }
  } else {
    if (normalizeOrigin(tab.url)) {
      const state = await windowState(tab.windowId);
      await saveWindow(tab.windowId, { ...state, lastSourceTab: tab.id });
    }
    const [board] = await boardCandidates(whiteboardOrigin, tab.windowId, true);
    if (board) await chrome.tabs.update(board.id, { active: true });
  }
}

async function openBoard(windowId) {
  const { whiteboardOrigin } = await settings();
  const [board] = await boardCandidates(whiteboardOrigin, windowId, true);
  if (board) await chrome.tabs.update(board.id, { active: true });
  else await chrome.tabs.create({ windowId, url: whiteboardOrigin });
  return { ok: true };
}

const failure = (error) => ({ ok: false, error: error instanceof Error ? error.message : error });

async function sendImage(tab, readImage, metadata) {
  const { whiteboardOrigin, maxEdge } = await settings();
  const target = await probeBoard(whiteboardOrigin, tab.windowId);
  if (!target) return failure("No open Whiteboard tab responded");
  const blob = await readImage();
  if (!blob.size || blob.size > imageLimit)
    throw new Error("Image must be between 1 byte and 15 MiB");
  const bytes = encodeBase64(new Uint8Array(await blob.arrayBuffer()));
  const result = await chrome.tabs.sendMessage(
    target.tab.id,
    {
      channel,
      type: "import-image",
      requestId: crypto.randomUUID(),
      targetOrigin: whiteboardOrigin,
      expectedBoardId: target.boardId,
      bytes,
      mimeType: blob.type,
      pageUrl: tab.url,
      pageTitle: tab.title,
      maxEdge: clampMoodboardMaxEdge(maxEdge),
      ...metadata,
    },
    { frameId: 0 },
  );
  return {
    ok: result?.ok === true,
    elementId: result?.elementId,
    boardId: result?.boardId,
    error: result?.ok ? undefined : (result?.error ?? "Open a board in Whiteboard and try again"),
  };
}

function sniffImage(bytes) {
  const startsWith = (...signature) => signature.every((value, index) => bytes[index] === value);
  if (startsWith(137, 80, 78, 71, 13, 10, 26, 10)) return "image/png";
  if (startsWith(255, 216, 255)) return "image/jpeg";
  const ascii = new TextDecoder().decode(bytes.subarray(0, 12));
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) return "image/gif";
  if (ascii.startsWith("RIFF") && ascii.endsWith("WEBP")) return "image/webp";
  return null;
}

async function fetchImage(url, tabUrl) {
  const signal = AbortSignal.timeout(15_000);
  let response = await fetch(url, { credentials: "omit", signal });
  if (
    (response.status === 401 || response.status === 403) &&
    allowsCredentialedRetry(url, tabUrl)
  ) {
    await response.body?.cancel();
    response = await fetch(url, { credentials: "include", redirect: "error", signal });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Could not fetch image (HTTP ${response.status})`);
  }
  if (Number(response.headers.get("content-length")) > imageLimit) {
    await response.body.cancel();
    throw new Error("Image exceeds the 15 MiB limit");
  }

  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > imageLimit) {
        await reader.cancel();
        throw new Error("Image exceeds the 15 MiB limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const blob = new Blob(chunks);
  const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  const mimeType = contentType?.startsWith("image/")
    ? contentType
    : sniffImage(new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
  if (!mimeType || !blob.size) throw new Error("The source did not return an image");
  return blob.slice(0, blob.size, mimeType);
}

function collectImage(tab, { sourceUrl, frameIndex, pageUrl }) {
  if (!normalizeOrigin(sourceUrl)) return failure("Choose an HTTP or HTTPS image");
  const frame =
    Number.isInteger(frameIndex) && frameIndex >= 1 && frameIndex <= 9 ? frameIndex : undefined;
  return sendImage(
    tab,
    async () => {
      try {
        return await fetchImage(sourceUrl, tab.url);
      } catch (error) {
        if (error instanceof TypeError) {
          throw new Error("Image could not be fetched. Allow site access or capture a region");
        }
        if (error.name === "TimeoutError") throw new Error("Image fetch timed out");
        throw error;
      }
    },
    { sourceUrl, pageUrl: pageUrl ?? tab.url, frameIndex: frame },
  );
}

async function captureRegion(tab, { rect, viewport, dpr }) {
  const crop = rect && viewport && clampCropRect(rect, viewport, dpr);
  if (!crop) return failure("Select a region on the page");
  return sendImage(
    tab,
    async () => {
      const stillActive = async () => {
        const [active] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
        return active?.id === tab.id && active.url === tab.url;
      };
      if (!(await stillActive())) throw new Error("Keep the source tab active while capturing");
      const screenshot = await chrome.tabs
        .captureVisibleTab(tab.windowId, { format: "png" })
        .catch(() => {
          throw new Error(
            "Capture needs site access. Use the popup or capture shortcut on this tab",
          );
        });
      if (!(await stillActive())) throw new Error("Keep the source tab active while capturing");
      const bitmap = await createImageBitmap(await (await fetch(screenshot)).blob());
      try {
        // Screenshot bounds can differ by a rounding pixel, for example on fractional scaling.
        const width = Math.min(crop.width, bitmap.width - crop.x);
        const height = Math.min(crop.height, bitmap.height - crop.y);
        if (width <= 0 || height <= 0) throw new Error("Selection is outside the screenshot");
        const canvas = new OffscreenCanvas(width, height);
        canvas
          .getContext("2d")
          .drawImage(bitmap, crop.x, crop.y, width, height, 0, 0, width, height);
        return await canvas.convertToBlob({ type: "image/png" });
      } finally {
        bitmap.close();
      }
    },
    { filename: "region.png" },
  );
}

async function startCrop(tab) {
  if (!normalizeOrigin(tab?.url)) return failure("Open a website to capture a region");
  try {
    await inject(tab.id, "content-source.js");
    return await chrome.tabs.sendMessage(tab.id, { type: "start-region-crop" }, { frameId: 0 });
  } catch {
    return failure("This tab does not allow region capture");
  }
}

async function showResult(tab, result) {
  try {
    await inject(tab.id, "content-source.js");
    await chrome.tabs.sendMessage(tab.id, { type: "collection-result", result }, { frameId: 0 });
  } catch {
    // A context menu can also be used on pages that prohibit injection.
    await chrome.action
      .setTitle({
        tabId: tab.id,
        title: result.ok ? "Image sent to Whiteboard" : result.error,
      })
      .catch(() => {});
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== menuId || !tab) return;
  run(
    Promise.resolve()
      .then(() =>
        collectImage(tab, {
          sourceUrl: info.srcUrl,
          pageUrl: info.frameUrl ?? info.pageUrl,
        }),
      )
      .catch(failure)
      .then((result) => showResult(tab, result)),
  );
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (!tab) return;
  const { windowId } = tab;
  if (command === "toggle-board-mode")
    run(inWindow(windowId, () => setBoardMode(windowId, undefined, tab)));
  if (command === "switch-to-board") run(inWindow(windowId, () => switchToBoard(tab)));
  if (command === "capture-region")
    run(
      startCrop(tab).then((result) => {
        if (!result?.ok)
          return showResult(tab, result ?? failure("Could not start region capture"));
      }),
    );
});

async function popupAction(message) {
  const tab = await chrome.tabs.get(message.tabId);
  const { windowId } = tab;
  switch (message.type) {
    case "get-board-mode": {
      const { boardMode } = await windowState(windowId);
      if (boardMode) await refreshTab(tab, true);
      return { ok: true, boardMode };
    }
    case "set-board-mode":
      return inWindow(windowId, () => setBoardMode(windowId, message.enabled === true, tab));
    case "open-board":
      return openBoard(windowId);
    case "start-crop":
      return startCrop(tab);
    default:
      return failure("Unknown collector action");
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !message) return;
  let task;
  if (sender.url === chrome.runtime.getURL("popup.html")) {
    task = popupAction(message);
  } else if (sender.tab && sender.frameId === 0) {
    if (message.type === "collect-image") {
      task = Promise.resolve().then(() => collectImage(sender.tab, message));
    }
    if (message.type === "capture-region") task = captureRegion(sender.tab, message);
  }
  if (!task) return;
  void task.then(respond, (error) => respond(failure(error)));
  return true;
});
