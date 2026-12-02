(() => {
  if (window.__whiteboardCollectorSourceInstalled) return;
  window.__whiteboardCollectorSourceInstalled = true;

  let mode;
  let hold;
  let suppressClick = false;
  let crop;
  let helpers;
  let revision = 0;
  let requestedMode = false;
  const feedback = new Map();

  const styles = `
    :host { all: initial; position: fixed; inset: 0; z-index: 2147483647;
      pointer-events: none; color-scheme: light; }
    :host([data-crop]) { pointer-events: auto; cursor: crosshair; touch-action: none; }
    .ring, .notice { position: absolute; display: grid; place-items: center;
      font: 600 14px/1.3 system-ui, sans-serif; color: white; background: #232133;
      border: 2px solid #a9a5ff; box-sizing: border-box; }
    .ring { width: 32px; height: 32px; border-radius: 50%; }
    .ring::before { content: ""; position: absolute; inset: -2px; border-radius: inherit;
      border: 2px solid white; animation: sweep 300ms linear both; }
    .pending::before { animation: pulse 650ms ease-in-out infinite alternate; }
    @keyframes sweep { from { clip-path: polygon(50% 50%, 50% 0, 50% 0); }
      25% { clip-path: polygon(50% 50%, 50% 0, 100% 0, 100% 50%); }
      50% { clip-path: polygon(50% 50%, 50% 0, 100% 0, 100% 100%, 50% 100%); }
      75% { clip-path: polygon(50% 50%, 50% 0, 100% 0, 100% 100%, 0 100%, 0 50%); }
      to { clip-path: polygon(50% 50%, 50% 0, 100% 0, 100% 100%, 0 100%, 0 0, 50% 0); } }
    @keyframes pulse { from { opacity: .35; } to { opacity: 1; } }
    .notice { max-width: min(320px, 100vw - 24px); padding: 6px 10px;
      border-radius: 6px; overflow-wrap: anywhere; }
    .selection { position: absolute; border: 2px solid #a9a5ff;
      background: #6965db35; box-sizing: border-box; }
    @media (prefers-reduced-motion: reduce) { .ring::before { animation: none; } }
  `;

  function overlay(className) {
    const host = document.createElement("whiteboard-collector-overlay");
    const shadow = host.attachShadow({ mode: "closed" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(styles);
    shadow.adoptedStyleSheets = [sheet];
    const box = document.createElement("div");
    box.className = className;
    shadow.append(box);
    document.documentElement.append(host);
    return { host, box };
  }

  function place(box, x, y) {
    box.style.left = `${Math.max(4, Math.min(x, innerWidth - box.offsetWidth - 4))}px`;
    box.style.top = `${Math.max(4, Math.min(y, innerHeight - box.offsetHeight - 4))}px`;
  }

  function clearFeedback(host) {
    clearTimeout(feedback.get(host));
    feedback.delete(host);
    host.remove();
  }

  function showResult(result, x = 12, y = 12, layer = overlay("notice")) {
    if (!layer.host.isConnected) return;
    layer.box.className = "notice";
    layer.box.role = "status";
    layer.box.textContent = result?.ok
      ? "✓ Sent to Whiteboard"
      : (result?.error ?? "Could not collect image");
    place(layer.box, x, y);
    feedback.set(
      layer.host,
      setTimeout(() => clearFeedback(layer.host), result?.ok ? 900 : 3500),
    );
  }

  function send(message) {
    return chrome.runtime.sendMessage(message).catch(() => ({
      ok: false,
      error: "Collector is unavailable. Reload the page and try again",
    }));
  }

  function probe(x, y) {
    const stack = document.elementsFromPoint(x, y);
    const images = new Set(stack.filter((element) => element instanceof HTMLImageElement));
    const visited = new Set();
    for (const element of stack.slice(0, 6)) {
      let nearby = element;
      for (let depth = 0; depth < 3 && nearby && nearby !== document.body; depth++) {
        if (nearby === document.documentElement) break;
        if (!visited.has(nearby)) {
          visited.add(nearby);
          for (const image of nearby.querySelectorAll("img")) images.add(image);
        }
        nearby = nearby.parentElement;
      }
    }
    const candidates = [];
    for (const image of images) {
      const { left, top, right, bottom, width, height } = image.getBoundingClientRect();
      if (x < left || x >= right || y < top || y >= bottom) continue;
      if (!image.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      candidates.push({
        width: Math.min(right, innerWidth) - Math.max(0, left),
        height: Math.min(bottom, innerHeight) - Math.max(0, top),
        currentSrc: image.currentSrc,
        src: image.getAttribute("src"),
        srcset: responsiveSources(image),
        baseUrl: image.baseURI,
      });
    }
    const candidate = helpers.selectCandidateImage(candidates);
    return candidate && helpers.pickBestImageUrl(candidate);
  }

  function responsiveSources(image) {
    const picture = image.parentElement;
    if (picture?.localName === "picture" && image.currentSrc) {
      // Prefer the active art-directed source over a different crop from the fallback image.
      for (const source of picture.querySelectorAll("source[srcset]")) {
        const srcset = source.getAttribute("srcset");
        const urls = srcset.split(/\s+/).map((token) => token.replace(/,+$/, ""));
        if (
          urls.some((url) => {
            try {
              return new URL(url, image.baseURI).href === image.currentSrc;
            } catch {
              return false;
            }
          })
        )
          return srcset;
      }
    }
    return image.getAttribute("srcset") ?? "";
  }

  function cancelHold() {
    if (!hold) return;
    clearTimeout(hold.timer);
    hold.layer?.host.remove();
    hold = undefined;
  }

  function pointerDown(event) {
    if (!event.isTrusted || event.button !== 0 || !event.isPrimary || crop) return;
    suppressClick = false;
    const target = event.composedPath().find((node) => node instanceof Element);
    if (
      target?.closest("input, textarea, select, button, label, [role='textbox']") ||
      target?.isContentEditable
    )
      return;
    if (
      event.altKey &&
      event.pointerType === "mouse" &&
      !(event.ctrlKey || event.metaKey || event.shiftKey)
    ) {
      if (target?.closest("a[href]")) {
        // Preserve modified link clicks unless the pointer actually begins a crop.
        beginHold(event, true);
      } else {
        startCrop(event);
      }
      return;
    }
    if (event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return;
    beginHold(event);
  }

  function beginHold(event, maybeCrop = false) {
    cancelHold();
    const { clientX: x, clientY: y, pointerId } = event;
    if (maybeCrop) {
      hold = { pointerId, x, y, maybeCrop };
      return;
    }
    const sourceUrl = probe(x, y);
    if (!sourceUrl) return;
    const layer = overlay("ring");
    place(layer.box, x + 12, y + 12);
    const timer = setTimeout(async () => {
      const { frameIndex } = hold;
      hold = undefined;
      suppressClick = true;
      layer.box.classList.add("pending");
      feedback.set(layer.host, undefined);
      const result = await send({ type: "collect-image", sourceUrl, frameIndex });
      showResult(result, x + 12, y + 12, layer);
    }, 300);
    hold = { pointerId, x, y, layer, timer };
  }

  function pointerMove(event) {
    if (!hold || event.pointerId !== hold.pointerId) return;
    if (Math.hypot(event.clientX - hold.x, event.clientY - hold.y) <= 8) return;
    if (hold.maybeCrop) {
      const { x, y, pointerId } = hold;
      hold = undefined;
      startCrop(event, { x, y, pointerId });
    } else {
      cancelHold();
    }
  }

  function modeKey(event) {
    if (
      !event.isTrusted ||
      !hold?.layer ||
      !/^[1-9]$/.test(event.key) ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    event.stopImmediatePropagation();
    hold.frameIndex = Number(event.key);
    hold.layer.box.textContent = event.key;
  }

  function blockClick(event) {
    if (!suppressClick || !event.isTrusted || event.detail === 0) return;
    suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function setMode(enabled) {
    if (enabled === Boolean(mode)) return;
    if (!enabled) {
      mode.abort();
      mode = undefined;
      cancelHold();
      stopCrop();
      suppressClick = false;
      for (const host of feedback.keys()) clearFeedback(host);
      return;
    }
    mode = new AbortController();
    const options = { signal: mode.signal, capture: true };
    window.addEventListener("pointerdown", pointerDown, options);
    window.addEventListener("pointermove", pointerMove, options);
    window.addEventListener("pointerup", endHold, options);
    window.addEventListener("pointercancel", endHold, options);
    window.addEventListener("dragstart", cancelHold, options);
    window.addEventListener("scroll", cancelHold, options);
    window.addEventListener("blur", cancelHold, options);
    window.addEventListener("click", blockClick, options);
    window.addEventListener("keydown", modeKey, options);
  }

  function endHold(event) {
    if (event.pointerId === hold?.pointerId) cancelHold();
  }

  function stopCrop() {
    if (!crop) return;
    crop.controller.abort();
    crop.layer.host.remove();
    crop = undefined;
  }

  function rectAt(start, event) {
    return {
      x: Math.min(start.x, event.clientX),
      y: Math.min(start.y, event.clientY),
      width: Math.abs(event.clientX - start.x),
      height: Math.abs(event.clientY - start.y),
    };
  }

  function startCrop(event, initialPoint) {
    let start = initialPoint;
    if (crop) return;
    cancelHold();
    for (const host of feedback.keys()) clearFeedback(host);
    const controller = new AbortController();
    const layer = overlay("selection");
    layer.host.setAttribute("data-crop", "");
    layer.box.hidden = true;
    crop = { controller, layer };
    const options = { signal: controller.signal, capture: true };
    const intercept = (evt) => {
      evt.preventDefault();
      evt.stopImmediatePropagation();
    };
    const begin = (evt) => {
      if (!evt.isTrusted || evt.button !== 0 || !evt.isPrimary || start) return;
      intercept(evt);
      start = { x: evt.clientX, y: evt.clientY, pointerId: evt.pointerId };
    };
    const draw = (evt) => {
      if (!evt.isTrusted || start?.pointerId !== evt.pointerId) return;
      intercept(evt);
      const { x, y, width, height } = rectAt(start, evt);
      Object.assign(layer.box.style, {
        left: `${x}px`,
        top: `${y}px`,
        width: `${width}px`,
        height: `${height}px`,
      });
      layer.box.hidden = false;
    };
    const finish = async (evt) => {
      if (!evt.isTrusted || start?.pointerId !== evt.pointerId) return;
      intercept(evt);
      const rect = rectAt(start, evt);
      const viewport = { width: innerWidth, height: innerHeight };
      const dpr = devicePixelRatio;
      stopCrop();
      if (mode) {
        suppressClick = true;
      } else {
        const click = new AbortController();
        const timer = setTimeout(() => click.abort(), 250);
        window.addEventListener(
          "click",
          (event) => {
            if (!event.isTrusted || event.detail === 0) return;
            intercept(event);
            clearTimeout(timer);
            click.abort();
          },
          { capture: true, signal: click.signal },
        );
      }
      if (rect.width < 2 || rect.height < 2) return;
      const previousRevision = revision;
      // Give Chromium a paint without the selection box before asking for the screenshot.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (revision !== previousRevision || document.visibilityState !== "visible") return;
      const result = await send({ type: "capture-region", rect, viewport, dpr });
      if (revision === previousRevision) showResult(result, rect.x, rect.y);
    };
    window.addEventListener("pointerdown", begin, options);
    window.addEventListener("pointermove", draw, options);
    window.addEventListener("pointerup", finish, options);
    window.addEventListener("pointercancel", stopCrop, options);
    window.addEventListener("resize", stopCrop, options);
    window.addEventListener("blur", stopCrop, options);
    window.addEventListener(
      "keydown",
      (evt) => {
        if (evt.isTrusted && evt.key === "Escape") {
          intercept(evt);
          stopCrop();
        }
      },
      options,
    );
    if (event) {
      if (start) draw(event);
      else begin(event);
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === "board-mode") {
      if (requestedMode !== message.boardMode) {
        requestedMode = message.boardMode;
        revision++;
      }
      const next = revision;
      if (!requestedMode) {
        setMode(false);
        respond({ ok: true });
        return;
      }
      if (helpers) {
        setMode(true);
        respond({ ok: true });
        return;
      }
      void import(chrome.runtime.getURL("shared.js")).then(
        (module) => {
          helpers = module;
          if (revision === next) setMode(true);
          respond({ ok: true });
        },
        () => respond({ ok: false, error: "Could not load collector gestures" }),
      );
      return true;
    }
    if (message?.type === "start-region-crop") {
      startCrop();
      respond({ ok: true });
    }
    if (message?.type === "collection-result") showResult(message.result);
  });
})();
