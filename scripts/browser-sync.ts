import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Page, chromium } from "playwright";
import { startServer } from "../packages/server/src/server";
import { type Ack, type BrowserBatch, scene, type serverEvent } from "../packages/shared/src";

const pathname = "/api/boards/default";
const token = "browser-fixture";
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
const shots = process.env.BROWSER_SCREENSHOTS;
const directory = await mkdtemp(join(tmpdir(), "whiteboard-browser-"));
const server = startServer({
  DATA_DIR: directory,
  PORT: "0",
  AUTH_MODE: "token",
  WHITEBOARD_API_TOKEN: token,
});
const origin = server.url.origin;
const url = origin + pathname;
const snapshot = async () => scene.parse(await (await fetch(url, { headers })).json());

async function until<T>(check: () => T | Promise<T>, description: string) {
  const cutoff = Date.now() + 7000;
  do {
    const result = await check();
    if (result) return result;
    await Bun.sleep(25);
  } while (Date.now() < cutoff);
  throw new Error(`Timed out: ${description}`);
}

async function agent(id: string, operation: object = { id, type: "box", x: 640, y: 440 }) {
  const response = await fetch(`${url}/batches`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      idempotencyKey: id,
      baseRevision: (await snapshot()).revision,
      operations: [operation],
    }),
  });
  assert.equal(response.status, 200, await response.text());
}

async function draw(page: Page, x: number, y: number) {
  await page.keyboard.press("r");
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let step = 1; step <= 20; step++) {
    await page.mouse.move(x + 15 * step, y + 10 * step);
  }
  await page.mouse.up();
}

async function screenshot(page: Page, name: string) {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

try {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  try {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
    const signIn = await context.request.post(`${origin}/api/session`, {
      headers: { Origin: origin },
      data: { token },
    });
    assert.equal(signIn.status(), 204);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const acks: Ack[] = [];
    const deltas: number[] = [];
    let snapshotLoads = 0;
    let reconnectBarrier: Promise<void> | undefined;
    let failReconnect = false;
    let snapshotAuthFailures = 0;
    const initialRequest = Promise.withResolvers<void>();
    const initialRelease = Promise.withResolvers<void>();
    await page.route(url, async (route) => {
      snapshotLoads++;
      if (snapshotLoads === 1) {
        await route.fulfill({ status: 503, json: { error: "Temporary snapshot failure" } });
        return;
      }
      if (snapshotLoads === 2) {
        initialRequest.resolve();
        await initialRelease.promise;
      }
      await reconnectBarrier;
      if (failReconnect) {
        failReconnect = false;
        await route.fulfill({ status: 503, json: { error: "Temporary reconnect failure" } });
        return;
      }
      const result = await route.fetch();
      if (result.status() === 401) snapshotAuthFailures++;
      await route.fulfill({ response: result });
    });
    let disconnect: (() => void) | undefined;
    const batches: BrowserBatch[] = [];
    let holdEdit = false;
    let holdAck = false;
    let replayRace = false;
    let heldBatch: BrowserBatch | undefined;
    let replayRevision: number | undefined;
    let holdDeleteAckFor: string | undefined;
    let delayedDeleteAck: { event: Ack; forward: () => void } | undefined;
    let beforeSend: ((batch: BrowserBatch) => Promise<void>) | undefined;
    let rejectEdit = false;
    await page.routeWebSocket(`**${pathname}/ws?*`, (client) => {
      const upstream = client.connectToServer();
      disconnect = () => {
        client.close();
        upstream.close();
      };
      client.onMessage(async (wire) => {
        if (typeof wire !== "string") throw new Error("Expected text batch");
        const batch = JSON.parse(wire) as BrowserBatch;
        batches.push(batch);
        if (rejectEdit) {
          rejectEdit = false;
          client.send(
            JSON.stringify({
              type: "error",
              status: 400,
              error: "Rejected edit fixture",
              batchId: batch.batchId,
            }),
          );
          return;
        }
        if (holdEdit) {
          holdEdit = false;
          heldBatch = batch;
          const expiry = String(Math.floor(Date.now() / 1000) - 60);
          const signature = new Bun.CryptoHasher("sha256", token)
            .update(`whiteboard-browser-session:${expiry}`)
            .digest("hex");
          await context.addCookies([
            { name: "whiteboard_session", value: `${expiry}.${signature}`, url: origin },
          ]);
          disconnect?.();
          return;
        }
        if (replayRace && batch.batchId === heldBatch?.batchId) {
          await agent("replay-race");
          replayRevision = (await snapshot()).revision;
          replayRace = false;
        }
        await beforeSend?.(batch);
        upstream.send(wire);
      });
      upstream.onMessage((wire) => {
        const event = JSON.parse(String(wire)) as ReturnType<typeof serverEvent.parse>;
        if (event.type === "ack") {
          if (
            holdDeleteAckFor &&
            event.canonicalElements.some((el) => el.isDeleted && el.id === holdDeleteAckFor)
          ) {
            holdDeleteAckFor = undefined;
            delayedDeleteAck = {
              event,
              forward: () => {
                acks.push(event);
                client.send(wire);
              },
            };
            return;
          }
          if (holdAck && event.accepted.length) {
            holdAck = false;
            disconnect?.();
            return;
          }
          acks.push(event);
        }
        if (event.type === "delta") {
          deltas.push(event.revision);
          if (event.elements.some((el) => el.id === "replay-race")) return;
        }
        client.send(wire);
      });
    });

    await page.goto(origin);
    await initialRequest.promise;
    await page.locator(".excalidraw").waitFor();
    assert.equal(await page.locator(".excalidraw.excalidraw--view-mode").count(), 1);
    await draw(page, 300, 260);
    assert.deepEqual((await snapshot()).elements, []);
    initialRelease.resolve();
    await until(
      async () => (await page.locator(".status").textContent()) === "Connected",
      "initial retry",
    );
    assert.equal(await page.locator(".excalidraw.excalidraw--view-mode").count(), 0);
    await page.locator(".message").waitFor({ state: "hidden" });

    const raw = {
      id: "minimum-raw",
      isDeleted: false,
      version: 1,
      versionNonce: 0,
      type: "rectangle",
      x: 720,
      y: 110,
      width: 90,
      height: 75,
      groupIds: [],
      angle: 0,
      backgroundColor: "#ff0000",
      strokeColor: "#1e1e1e",
      fillStyle: "solid",
      strokeWidth: 2,
      strokeStyle: "solid",
      roughness: 1,
      opacity: 100,
      seed: 1,
      roundness: null,
    };
    await agent("create-minimum-raw", { type: "raw", id: raw.id, element: raw });
    const canvas = page.locator(".excalidraw canvas.interactive");
    const rawScreen = await canvas.boundingBox();
    assert.ok(rawScreen);
    // The attempted draw in view mode panned the canvas by 300 × 200.
    const rawCenter = { x: rawScreen.x + raw.x + 330, y: rawScreen.y + raw.y + 230 };
    const rawPixel = () =>
      page.locator(".excalidraw canvas.static").evaluate((el, point) => {
        if (!(el instanceof HTMLCanvasElement)) return [];
        const bounds = el.getBoundingClientRect();
        const x = ((point.x - bounds.x) * el.width) / bounds.width;
        const y = ((point.y - bounds.y) * el.height) / bounds.height;
        return [...(el.getContext("2d")?.getImageData(x, y, 1, 1).data ?? [])];
      }, rawCenter);
    await until(async () => {
      assert.equal(errors.length, 0, errors.join("\n"));
      return (await rawPixel()).join() === "255,0,0,255";
    }, "smallest accepted raw element rendered red").catch(async (error) => {
      await screenshot(page, "minimum-raw-failure");
      throw new Error(JSON.stringify({ rawCenter, pixel: await rawPixel(), errors, deltas }), {
        cause: error,
      });
    });
    const cursor = () => canvas.evaluate((el) => getComputedStyle(el).cursor);
    await page.mouse.move(rawCenter.x, rawCenter.y);
    await until(async () => (await cursor()) === "move", "hover hits the minimum raw rectangle");
    assert.equal(errors.length, 0, errors.join("\n"));
    await screenshot(page, "minimum-raw-desktop");

    const ackCount = acks.length;
    await page.keyboard.press("r");
    await page.mouse.move(300, 260);
    await page.mouse.down();
    for (let step = 1; step <= 20; step++) {
      await page.mouse.move(300 + 15 * step, 260 + 10 * step);
      if (step === 10) await agent("during-gesture");
      await Bun.sleep(50);
    }
    await screenshot(page, "gesture-during");
    assert.ok(
      acks.length > ackCount,
      JSON.stringify({
        description: "expected real acknowledgements during the pointer gesture",
        stats: await snapshot(),
        acks,
        errors,
        message: await page.locator("main").textContent(),
      }),
    );
    await page.mouse.up();
    const rectangle = await until(async () => {
      return (await snapshot()).elements.find(
        (el) => el.type === "rectangle" && el.width === 300 && el.height === 200,
      );
    }, "full 300 × 200 rectangle");
    await screenshot(page, "gesture-desktop");

    const uploadStarted = Promise.withResolvers<void>();
    const uploadRelease = Promise.withResolvers<void>();
    await page.route(`${origin}/api/assets`, async (route) => {
      uploadStarted.resolve();
      await uploadRelease.promise;
      await route.continue();
    });
    const data = await page.evaluateHandle(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 48;
      const paint = canvas.getContext("2d");
      if (!paint) throw new Error("Missing 2D context");
      paint.fillStyle = "red";
      paint.fillRect(0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((result) => (result ? resolve(result) : reject(new Error("No PNG")))),
      );
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob], "fixture.png", { type: blob.type }));
      return transfer;
    });
    await page.locator(".excalidraw").dispatchEvent("drop", {
      dataTransfer: data,
      clientX: 550,
      clientY: 280,
    });
    await uploadStarted.promise;
    const deltaCount = deltas.length;
    await agent("during-upload");
    await until(() => deltas.length > deltaCount, "remote delta during upload");
    await page.evaluate(() => new Promise(requestAnimationFrame));
    uploadRelease.resolve();
    await until(
      async () => (await snapshot()).elements.find((el) => el.type === "image" && el.fileId),
      "image retained and saved",
    );

    await page.keyboard.press("v");
    await page.mouse.click(300, 330);
    await page.keyboard.press("Delete");
    await until(
      () =>
        acks.some((ack) =>
          ack.canonicalElements.some((el) => el.id === rectangle.id && el.isDeleted),
        ),
      "delete ACK",
    );
    assert.ok((await snapshot()).tombstones.some((el) => el.id === rectangle.id));
    await page.keyboard.press("Control+z");
    await until(
      async () => (await snapshot()).elements.find((el) => el.id === rectangle.id),
      "undo restored the ACKed delete",
    );

    for (const reconnect of [false, true]) {
      const before = (await snapshot()).revision;
      const batchCount = batches.length;
      delayedDeleteAck = undefined;
      holdDeleteAckFor = rectangle.id;
      await page.mouse.click(300, 330);
      await page.keyboard.press("Delete");
      const delayed = await until(() => delayedDeleteAck, "held delete ACK");
      const tombstone = delayed.event.canonicalElements.find(
        (el) => el.id === rectangle.id && el.isDeleted,
      );
      assert.ok(tombstone?.isDeleted && tombstone.deletedRevision !== undefined);
      assert.ok(tombstone.deletedRevision > before);
      await page.keyboard.press("Control+z");
      if (reconnect) {
        const releaseReplay = Promise.withResolvers<void>();
        beforeSend = async ({ batchId }) => {
          if (batchId === delayed.event.batchId) await releaseReplay.promise;
        };
        assert.ok(disconnect);
        disconnect();
        try {
          await until(
            () =>
              batches.slice(batchCount).filter(({ batchId }) => batchId === delayed.event.batchId)
                .length === 2,
            "delete replay blocked after the reconnect snapshot",
          );
          await page.mouse.move(280, 330);
          await page.mouse.move(300, 330);
          await until(
            async () => (await cursor()) === "move",
            "reconnect snapshot retained the pending undo before replay ACK",
          );
        } finally {
          beforeSend = undefined;
          releaseReplay.resolve();
        }
      } else {
        delayed.forward();
      }
      await until(
        async () => (await snapshot()).elements.find((el) => el.id === rectangle.id),
        "undo restored the delete committed before its ACK",
      );
      const restore = batches
        .slice(batchCount)
        .find((batch) => batch.elements.some((el) => el.id === rectangle.id && !el.isDeleted));
      assert.equal(restore?.baseRevision, tombstone.deletedRevision);
      await until(
        async () => (await page.locator(".status").textContent()) === "Connected",
        "undo queue drained",
      );
    }

    const mounted = await canvas.elementHandle();
    assert.ok(mounted);
    holdEdit = true;
    await draw(page, 240, 570);
    const dialog = page.getByRole("dialog", { name: "Board access token" });
    await dialog.waitFor();
    assert.equal(snapshotAuthFailures, 1);
    assert.ok(await canvas.evaluate((el, before) => el === before, mounted));
    assert.equal(await page.locator(".excalidraw.excalidraw--view-mode").count(), 1);
    assert.ok(
      await dialog.getByLabel("Board access token").evaluate((el) => document.activeElement === el),
    );
    await page.keyboard.press("Escape");
    assert.ok(await dialog.isVisible());
    await screenshot(page, "signin-desktop");
    await page.setViewportSize({ width: 390, height: 844 });
    await screenshot(page, "signin-mobile");
    await page.setViewportSize({ width: 1200, height: 900 });
    // The reauthenticated flight commits, but loses its ACK. Interleave a
    // real agent commit before its replay and suppress the corresponding delta.
    const beforeReplayLoads = snapshotLoads;
    holdAck = true;
    await dialog.getByLabel("Board access token").fill(token);
    await dialog.getByRole("button", { name: "Sign In" }).click();
    await dialog.waitFor({ state: "hidden" });
    await until(() => !holdAck, "first ACK was lost after the restored session");
    replayRace = true;
    await until(
      () => acks.some((ack) => ack.replayed && ack.revision === replayRevision),
      "replayed ACK with newer revision",
    );
    await until(
      async () => (await page.locator(".status").textContent()) === "Connected",
      "queue drained",
    );
    assert.ok(await canvas.evaluate((el, before) => el === before, mounted));
    assert.ok(heldBatch?.elements.length);
    assert.ok((await snapshot()).elements.some((el) => el.id === heldBatch?.elements[0]?.id));
    assert.equal(
      snapshotLoads,
      beforeReplayLoads + 3,
      "sign-in, reconnect and the ahead replay ACK should each load a snapshot",
    );
    assert.ok(deltas.includes(replayRevision ?? -1), "the concurrent agent delta was withheld");
    const offline = Promise.withResolvers<void>();
    reconnectBarrier = offline.promise;
    const beforeOffline = (await snapshot()).revision;
    assert.ok(disconnect);
    disconnect();
    await until(
      async () => (await page.locator(".status").textContent()) === "Reconnecting…",
      "offline editor",
    );
    await page.keyboard.press("v");
    await page.mouse.move(300, 330);
    await page.mouse.down();
    await page.mouse.move(360, 390, { steps: 10 });
    await page.mouse.up();
    await agent("delete-offline-shape", { id: rectangle.id, type: "delete", x: 0, y: 0 });
    const tombstone = (await snapshot()).tombstones.find((el) => el.id === rectangle.id);
    assert.ok(tombstone);
    const beforeReconnectBatches = batches.length;
    reconnectBarrier = undefined;
    offline.resolve();
    const stale = await until(
      () =>
        batches
          .slice(beforeReconnectBatches)
          .find((batch) => batch.elements.some((el) => el.id === rectangle.id && !el.isDeleted)),
      "queued stale edit sent after reconnect",
    );
    assert.equal(stale.baseRevision, beforeOffline);
    await until(
      () =>
        acks.some(
          (ack) => ack.batchId === stale.batchId && ack.replayed && ack.accepted.length === 0,
        ),
      "stale edit rejected",
    );
    assert.ok(!(await snapshot()).elements.some((el) => el.id === rectangle.id));
    for (const [type, shortcut, y] of [
      ["arrow", "5", 160],
      ["freedraw", "7", 410],
    ] as const) {
      const earlierAcks = acks.length;
      await page.keyboard.press(shortcut);
      await page.mouse.move(720, y);
      await page.mouse.down();
      for (let step = 1; step <= 20; step++) {
        await page.mouse.move(720 + 15 * step, y + 10 * step);
        await Bun.sleep(50);
      }
      assert.ok(
        acks
          .slice(earlierAcks)
          .some((ack) => ack.canonicalElements.some((el) => !el.isDeleted && el.type === type)),
        `expected a live ACK during the ${type} gesture`,
      );
      await page.mouse.up();
      await until(
        async () =>
          (await snapshot()).elements.find(
            (el) => el.type === type && (el.width ?? 0) >= 290 && (el.height ?? 0) >= 190,
          ),
        `full ${type} gesture`,
      );
    }

    const beforeForeignDelete = batches.length;
    const releaseDelete = Promise.withResolvers<void>();
    beforeSend = async (batch) => {
      if (batch.elements.some((el) => el.id === raw.id && el.isDeleted))
        await releaseDelete.promise;
    };
    await page.keyboard.press("v");
    await page.mouse.click(rawCenter.x, rawCenter.y);
    await page.keyboard.press("Delete");
    const sentDelete = await until(
      () =>
        batches
          .slice(beforeForeignDelete)
          .find((batch) => batch.elements.some((el) => el.id === raw.id && el.isDeleted)),
      "local delete held before it reaches the server",
    );
    const sentTombstone = sentDelete.elements.find((el) => el.id === raw.id);
    assert.ok(sentTombstone?.isDeleted && sentTombstone.versionNonce > 0);
    await page.keyboard.press("Control+z");
    try {
      await agent("foreign-delete", {
        type: "raw",
        id: raw.id,
        element: { ...sentTombstone, versionNonce: 0 },
      });
    } finally {
      beforeSend = undefined;
      releaseDelete.resolve();
    }
    const staleUndo = await until(
      () =>
        batches
          .slice(batches.indexOf(sentDelete) + 1)
          .find((batch) => batch.elements.some((el) => el.id === raw.id && !el.isDeleted)),
      "queued Undo against the competing foreign delete",
    );
    assert.equal(staleUndo.baseRevision, sentDelete.baseRevision);
    const foreignAck = await until(
      () => acks.find((ack) => ack.batchId === staleUndo.batchId),
      "acknowledgement of the stale undo",
    );
    assert.ok(!foreignAck.accepted.includes(raw.id));
    assert.ok(
      (await snapshot()).tombstones.some((el) => el.id === raw.id && el.versionNonce === 0),
    );

    const status = page.locator(".status");
    await until(
      async () => (await status.textContent()) === "Connected",
      "foreign delete queue drained",
    );
    rejectEdit = true;
    await draw(page, 330, 600);
    await until(() => !rejectEdit, "edit reached the rejection fixture");
    const rejectedMessage = page.getByText("Rejected edit fixture", { exact: true });
    await rejectedMessage.waitFor({ timeout: 7000 });
    failReconnect = true;
    assert.ok(disconnect);
    disconnect();
    await page.getByText("Temporary reconnect failure", { exact: true }).waitFor({ timeout: 7000 });
    await until(
      async () =>
        (await status.textContent()) === "Connected" && (await rejectedMessage.isVisible()),
      "successful reconnect clears the connection error and retains the edit error",
    );

    const expiring = await browser.newContext();
    try {
      const expiry = String(Math.ceil(Date.now() / 1000) + 2);
      const signature = new Bun.CryptoHasher("sha256", token)
        .update(`whiteboard-browser-session:${expiry}`)
        .digest("hex");
      await expiring.addCookies([
        { name: "whiteboard_session", value: `${expiry}.${signature}`, url: origin },
      ]);
      const expiringPage = await expiring.newPage();
      expiringPage.on("pageerror", (error) => errors.push(error.message));
      await expiringPage.goto(origin);
      await until(
        async () => (await expiringPage.locator(".status").textContent()) === "Connected",
        "socket opened before its session expiry",
      );
      await expiringPage.getByRole("dialog", { name: "Board access token" }).waitFor();
    } finally {
      await expiring.close();
    }

    assert.deepEqual(errors, []);
    console.log(
      "Chromium passed raw rendering and hover, live gestures and upload, delete/Undo races, reconnect and replay, and open-socket session expiry.",
    );
  } finally {
    await browser.close();
  }
} finally {
  await server.stop();
  await rm(directory, { recursive: true, force: true });
}
