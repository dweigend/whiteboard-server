import { allSites, clampMoodboardMaxEdge, defaults, normalizeOrigin } from "./shared.js";

const mode = document.querySelector("#board-mode");
const originField = document.querySelector("#origin");
const maxEdge = document.querySelector("#max-edge");
const allSiteAccess = document.querySelector("#all-sites");
const save = document.querySelector("#save");
const open = document.querySelector("#open");
const capture = document.querySelector("#capture");
const status = document.querySelector("#status");
let tabId;

function inform(message, error = false) {
  status.textContent = message;
  status.dataset.error = String(error);
}

async function action(type, details) {
  const result = await chrome.runtime.sendMessage({ type, tabId, ...details });
  if (!result?.ok) throw new Error(result?.error ?? "Collector is unavailable. Try again");
  return result;
}

async function withControl(control, callback) {
  control.disabled = true;
  inform("");
  try {
    await callback();
  } catch (error) {
    inform(error.message, true);
  } finally {
    control.disabled = false;
  }
}

mode.addEventListener("change", () => {
  const enabled = mode.checked;
  void withControl(mode, async () => {
    try {
      mode.checked = (await action("set-board-mode", { enabled })).boardMode;
    } catch (error) {
      mode.checked = !enabled;
      throw error;
    }
  });
});

document.querySelector("#settings").addEventListener("submit", (event) => {
  event.preventDefault();
  const whiteboardOrigin = normalizeOrigin(originField.value);
  const size = clampMoodboardMaxEdge(maxEdge.valueAsNumber);
  if (!whiteboardOrigin) {
    originField.focus();
    inform("Enter an HTTP or HTTPS Whiteboard URL", true);
    return;
  }
  const { protocol, hostname } = new URL(whiteboardOrigin);
  void withControl(save, async () => {
    // Chrome host grants cover every port on this host. Imports still match the exact origin.
    const allowed = await chrome.permissions.request({ origins: [`${protocol}//${hostname}/*`] });
    if (!allowed) throw new Error("Allow access to the Whiteboard URL to save it");
    await chrome.storage.local.set({ whiteboardOrigin, maxEdge: size });
    originField.value = whiteboardOrigin;
    maxEdge.value = size;
    inform("Settings saved");
  });
});

allSiteAccess.addEventListener("change", () => {
  const enabled = allSiteAccess.checked;
  void withControl(allSiteAccess, async () => {
    try {
      const change = enabled ? chrome.permissions.request : chrome.permissions.remove;
      await change({ origins: allSites });
    } finally {
      allSiteAccess.checked = await chrome.permissions.contains({ origins: allSites });
    }
    if (enabled && !allSiteAccess.checked) inform("All-site access declined");
  });
});

open.addEventListener(
  "click",
  () =>
    void withControl(open, async () => {
      await action("open-board");
      window.close();
    }),
);
capture.addEventListener(
  "click",
  () =>
    void withControl(capture, async () => {
      await action("start-crop");
      window.close();
    }),
);

async function init() {
  const [values, allGranted, [tab]] = await Promise.all([
    chrome.storage.local.get(defaults),
    chrome.permissions.contains({ origins: allSites }),
    chrome.tabs.query({ active: true, currentWindow: true }),
  ]);
  originField.value = values.whiteboardOrigin;
  maxEdge.value = clampMoodboardMaxEdge(values.maxEdge);
  allSiteAccess.checked = allGranted;
  save.disabled = false;
  allSiteAccess.disabled = false;
  if (!tab?.id) throw new Error("No active browser tab");
  tabId = tab.id;
  mode.checked = (await action("get-board-mode")).boardMode;
  mode.disabled = false;
  open.disabled = false;
  capture.disabled = false;
}

void init().catch((error) => inform(error.message, true));
