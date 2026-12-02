(() => {
  if (window.__whiteboardCollectorBridgeInstalled) return;
  window.__whiteboardCollectorBridgeInstalled = true;

  const channel = "whiteboard-collector-v1";
  const origin = window.location.origin;

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.channel !== channel) return;
    const { type, requestId, targetOrigin, ...payload } = message;
    if (targetOrigin !== origin) return;
    if (type !== "import-image" && type !== "ping") return;

    const ping = type === "ping";
    const expected = ping ? "pong" : "import-result";
    const controller = new AbortController();
    const finish = (result) => {
      controller.abort();
      respond(result);
    };
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          error: ping
            ? "No open Whiteboard tab responded"
            : "Import timed out waiting for confirmation; check the board before retrying.",
        }),
      ping ? 1500 : 20_000,
    );
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    window.addEventListener(
      "message",
      (event) => {
        if (event.source !== window || event.origin !== origin) return;
        const data = event.data;
        if (data?.channel === channel && data.requestId === requestId && data.type === expected) {
          finish(data);
        }
      },
      { signal: controller.signal },
    );
    if (ping) {
      window.postMessage({ channel, type, requestId }, origin);
    } else {
      void import(chrome.runtime.getURL("shared.js"))
        .then(({ decodeBase64 }) => {
          if (controller.signal.aborted) return;
          const bytes = decodeBase64(payload.bytes).buffer;
          window.postMessage({ ...payload, bytes, channel, type, requestId }, origin, [bytes]);
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            finish({ ok: false, error: "Could not read the collected image" });
          }
        });
    }
    return true;
  });
})();
