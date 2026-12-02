import {
  type Ack,
  type BoardAgentEvent,
  type BrowserBatch,
  type CommentEvent,
  type Element,
  REST_LIMIT,
  WS_LIMIT,
  ack,
  liveElement,
  scene,
  serverEvent,
  tombstone,
  winsLww,
} from "@whiteboard/shared";

export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function request(url: string, init?: RequestInit) {
  const response = await fetch(url, init).catch((error: unknown) => {
    if (init?.signal?.aborted) throw error;
    throw new RequestError(0, "The server can't be reached. Check your connection.");
  });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined);
    throw new RequestError(
      response.status,
      typeof body?.error === "string" ? body.error : "Request failed",
    );
  }
  return response;
}

export function post(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function signature(el: Element) {
  return `${el.version}:${el.versionNonce}:${el.isDeleted}`;
}

function sameRenderedElement(a: Element, b: Element) {
  return (
    signature(a) === signature(b) &&
    (a.isDeleted || b.isDeleted || (a.index === b.index && a.status === b.status))
  );
}

function order(a: Element, b: Element) {
  const left = a.isDeleted ? "" : (a.index ?? "");
  const right = b.isDeleted ? "" : (b.index ?? "");
  return left < right ? -1 : left > right ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

type EditorScene = { elements: readonly Element[]; protectedIds: ReadonlySet<string> };
type Edit = { element: Element; baseRevision: number };
type Flight = { batch: BrowserBatch; wire: string; bytes: number };
export type Status = "Connecting…" | "Reconnecting…" | "Saving…" | "Connected";

export type SyncHandlers = {
  read: () => EditorScene;
  apply: (entries: readonly Element[], changed: boolean) => void;
  ready: () => void;
  connected: () => void;
  status: (status: Status) => void;
  comment: (event: CommentEvent) => void;
  /** Another agent works on the board now, or its session has changed. */
  agent: (event: BoardAgentEvent) => void;
  /** The board does not exist, or was deleted while open. */
  missing: () => void;
  connectionError: (error: unknown) => void;
  editError: (error: unknown) => void;
};

function awaitsUpload(el: Element) {
  return !el.isDeleted && el.type === "image" && !el.fileId;
}

export class BoardSync {
  private canonical = new Map<string, Element>();
  private pending = new Map<string, Edit>();
  private knownDeleted = new Map<string, number>();
  /** Elements that failed local validation, with the signature that failed. */
  private rejected = new Map<string, string>();
  private discarded = new Set<string>();
  private deferred = new Set<string>();
  private visible = new Map<string, string>();
  private flight?: Flight;
  private socket?: WebSocket;
  private currentRevision = 0;
  private stopped = false;
  private loading = true;
  private locked = false;
  private connecting = false;
  private connected = false;
  private retries = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private sendTimer?: ReturnType<typeof setTimeout>;
  private ackTimer?: ReturnType<typeof setTimeout>;
  private work = Promise.resolve();
  private readonly clientId = crypto.randomUUID();

  constructor(
    private readonly url: string,
    private readonly on: SyncHandlers,
  ) {}

  /** The latest server revision that was applied to the board. */
  get revision() {
    return this.currentRevision;
  }

  async start() {
    if (this.stopped || this.locked || this.connecting) return;
    this.connecting = true;
    try {
      // WebSocket upgrade errors do not expose HTTP status to the browser.
      await this.work;
      if (this.stopped || this.locked) return;
      await this.refresh();
      if (!this.stopped && !this.locked) this.connect();
    } catch (error) {
      if (error instanceof RequestError && error.status === 404) {
        this.close();
      } else {
        this.report(error);
        this.scheduleReconnect();
      }
    } finally {
      this.connecting = false;
    }
  }

  private close() {
    if (this.stopped) return;
    this.stop();
    this.on.missing();
  }

  resume() {
    this.locked = false;
    this.retries = 0;
    this.on.status("Connecting…");
    void this.start();
  }

  report(error: unknown) {
    if (this.stopped) return;
    if (error instanceof RequestError && error.status === 401) {
      this.locked = true;
      clearTimeout(this.retryTimer);
      this.socket?.close();
    }
    this.on.connectionError(error);
  }

  reportEdit(error: unknown) {
    if (this.stopped) return;
    if (error instanceof RequestError && error.status === 401) this.report(error);
    else this.on.editError(error);
  }

  private scheduleReconnect() {
    if (this.stopped || this.locked) return;
    this.on.status(this.loading ? "Connecting…" : "Reconnecting…");
    this.retryTimer = setTimeout(
      () => void this.start(),
      Math.min(250 * 2 ** this.retries++, 5000),
    );
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.sendTimer);
    clearTimeout(this.ackTimer);
    this.socket?.close();
  }

  private get saving() {
    return this.pending.size > 0 || this.flight !== undefined;
  }

  get unsaved() {
    return !this.stopped && (this.saving || this.rejected.size > 0);
  }

  get hasDeferred() {
    return !this.stopped && this.deferred.size > 0;
  }

  /** Whether the server has this element, so that other records can refer to it. */
  stores(id: string) {
    return this.canonical.get(id)?.isDeleted === false;
  }

  /** Loads the latest board. Does nothing while disconnected, because reconnecting does it too. */
  resync() {
    this.enqueue(async () => {
      if (this.connected) await this.refresh();
    });
    return this.work;
  }

  /**
   * Saves local edits now. Returns false if an edit can't be saved, if a remote
   * update is still deferred behind an active gesture, or if the server has not
   * confirmed all edits in time.
   */
  async flush(timeout = 5000) {
    const cutoff = Date.now() + timeout;
    while (!this.stopped) {
      this.capture();
      if (this.deferred.size) this.render();
      clearTimeout(this.sendTimer);
      this.sendTimer = undefined;
      this.transmit();
      if (!this.unsaved && !this.deferred.size && !this.on.read().elements.some(awaitsUpload))
        return true;
      // Waiting does not fix a rejected edit.
      if (!this.saving && this.rejected.size) return false;
      if (this.locked || Date.now() >= cutoff) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  }

  private render() {
    if (this.stopped) return;
    const { elements: current, protectedIds } = this.on.read();
    const local = new Map(current.map((el) => [el.id, el]));
    const merged = new Map(this.canonical);
    const overlay = (el: Element, baseRevision: number) => {
      const prior = this.canonical.get(el.id);
      if (!winsLww(el, merged.get(el.id))) return;
      if (
        prior?.isDeleted &&
        !el.isDeleted &&
        (baseRevision < (prior.deletedRevision ?? 0) || el.version <= prior.version)
      )
        return;
      merged.set(el.id, el);
    };
    if (this.flight) {
      for (const el of this.flight.batch.elements) overlay(el, this.flight.batch.baseRevision);
    }
    for (const edit of this.pending.values()) overlay(edit.element, edit.baseRevision);

    this.deferred.clear();
    const result = new Map<string, Element>();
    for (const [id, entry] of merged) {
      const el = local.get(id);
      if (el && protectedIds.has(id)) {
        result.set(id, el);
        if (!sameRenderedElement(el, entry)) this.deferred.add(id);
      } else if (
        el &&
        !this.discarded.has(id) &&
        (sameRenderedElement(el, entry) || (el.isDeleted === entry.isDeleted && winsLww(el, entry)))
      ) {
        result.set(id, el);
      } else if (!entry.isDeleted || el) {
        // Copy wire records before handing them to the editor, including nested
        // fields of existing local elements retained by a compact tombstone.
        const replacement = structuredClone(entry.isDeleted ? { ...el, ...entry } : entry);
        result.set(id, replacement);
        this.visible.set(id, signature(replacement));
      }
      if (entry.isDeleted && (!el || result.get(id)?.isDeleted)) {
        this.knownDeleted.set(id, entry.deletedRevision ?? this.revision);
      } else if (!this.canonical.get(id)?.isDeleted) {
        this.knownDeleted.delete(id);
      }
    }
    for (const el of current) {
      if (merged.has(el.id)) continue;
      if (!this.discarded.has(el.id) || protectedIds.has(el.id)) {
        result.set(el.id, el);
        if (this.discarded.has(el.id)) this.deferred.add(el.id);
      }
    }
    for (const id of this.discarded) {
      if (!this.deferred.has(id)) this.discarded.delete(id);
    }
    const ordered = [...result.values()].sort(order);
    this.on.apply(
      ordered,
      ordered.length !== current.length || ordered.some((el, index) => el !== current[index]),
    );
  }

  capture() {
    if (this.loading || this.stopped) return;
    const { elements, protectedIds } = this.on.read();
    if (this.rejected.size) {
      // Drop entries that were edited, replaced by a remote change, or removed.
      const stamps = new Map(elements.map((el) => [el.id, signature(el)]));
      for (const [id, stamp] of this.rejected) {
        if (stamps.get(id) !== stamp) this.rejected.delete(id);
      }
    }
    for (const el of elements) {
      const stamp = signature(el);
      if (this.visible.get(el.id) === stamp) continue;
      if (awaitsUpload(el)) continue;
      this.visible.set(el.id, stamp);
      // Unlike the combined schema, these report the actual problem.
      const checked = (el.isDeleted ? tombstone : liveElement).safeParse(el);
      if (!checked.success) {
        this.rejected.set(el.id, stamp);
        this.reportEdit(new Error(checked.error.issues[0]?.message ?? "Invalid drawing element"));
        continue;
      }
      const prior = this.canonical.get(el.id);
      let baseRevision = this.pending.get(el.id)?.baseRevision ?? this.revision;
      if (!el.isDeleted && prior?.isDeleted) {
        const deletedRevision = prior.deletedRevision ?? this.revision;
        if ((this.knownDeleted.get(el.id) ?? -1) < deletedRevision) {
          baseRevision = Math.min(baseRevision, Math.max(0, deletedRevision - 1));
        } else {
          baseRevision = Math.max(baseRevision, deletedRevision);
        }
      }
      this.discarded.delete(el.id);
      this.pending.set(el.id, { element: structuredClone(checked.data), baseRevision });
    }
    if ([...this.deferred].some((id) => !protectedIds.has(id))) {
      // onChange runs during Excalidraw's update lifecycle.
      queueMicrotask(() => this.render());
    }
    if (this.pending.size && !this.sendTimer) {
      if (!this.locked) this.on.status("Saving…");
      this.sendTimer = setTimeout(() => {
        this.sendTimer = undefined;
        this.transmit();
      }, 45);
    }
  }

  private async refresh(accepted?: readonly string[]) {
    const board = scene.parse(await (await request(this.url)).json());
    if (this.stopped) return;
    this.capture();
    this.currentRevision = board.revision;
    this.canonical = new Map([...board.elements, ...board.tombstones].map((el) => [el.id, el]));
    this.rebasePendingRestores();
    if (accepted) this.discardFlight(accepted);
    this.render();
    if (this.loading) {
      this.loading = false;
      this.on.ready();
    }
  }

  private connect() {
    if (this.stopped) return;
    const wsUrl = new URL(`${this.url}/ws`, location.href);
    wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
    wsUrl.searchParams.set("revision", String(this.revision));
    const socket = new WebSocket(wsUrl);
    this.socket = socket;
    socket.onopen = () => {
      if (this.stopped || socket !== this.socket) return;
      this.enqueue(async () => {
        if (this.stopped || socket !== this.socket || socket.readyState !== WebSocket.OPEN) return;
        this.retries = 0;
        this.connected = true;
        this.on.connected();
        this.on.status(this.saving ? "Saving…" : "Connected");
        this.transmit(true);
      });
    };
    socket.onmessage = ({ data }) => {
      if (socket !== this.socket) return;
      this.enqueue(async () => {
        if (socket !== this.socket) return;
        const event = serverEvent.parse(JSON.parse(data));
        if (event.type === "board:agent") {
          this.on.agent(event);
        } else if ("comment" in event) {
          this.on.comment(event);
        } else if (event.type === "ack") {
          await this.accept(event);
        } else if (event.type === "delta") {
          if (event.revision <= this.revision) return;
          if (event.revision !== this.revision + 1) {
            await this.refresh();
            return;
          }
          this.capture();
          this.currentRevision = event.revision;
          this.update(event.elements);
        } else if (event.type === "sync_required") {
          if (event.batchId && this.flight?.batch.batchId === event.batchId)
            await this.fallback(this.flight);
          else if (event.revision > this.revision) await this.refresh();
        } else if (event.status === 401) {
          this.report(new RequestError(401, event.error));
        } else if (event.status === 429 || event.status === 503) {
          socket.close();
        } else if (this.flight && (!event.batchId || event.batchId === this.flight.batch.batchId)) {
          await this.rejectFlight(new RequestError(event.status, event.error));
        }
      });
    };
    socket.onclose = ({ code, reason }) => {
      if (this.stopped || socket !== this.socket) return;
      clearTimeout(this.ackTimer);
      this.connected = false;
      if (code === 4404) {
        this.close();
        return;
      }
      if (code === 4401) {
        this.report(new RequestError(401, reason || "Session expired"));
        return;
      }
      this.scheduleReconnect();
    };
  }

  private enqueue(work: () => Promise<void>) {
    this.work = this.work
      .then(async () => {
        if (!this.stopped) await work();
      })
      .catch((error: unknown) => {
        if (!this.stopped) {
          this.report(error);
          this.socket?.close();
        }
      });
  }

  private transmit(retry = false) {
    const socket = this.socket;
    if (
      this.stopped ||
      this.locked ||
      !this.connected ||
      socket?.readyState !== WebSocket.OPEN ||
      (this.flight && !retry)
    )
      return;
    if (!this.flight && this.pending.size) {
      const batch: BrowserBatch = {
        batchId: crypto.randomUUID(),
        senderClientId: this.clientId,
        baseRevision: this.pending.values().next().value?.baseRevision ?? this.revision,
        elements: [],
      };
      let bytes = new Blob([JSON.stringify(batch)]).size;
      for (const [id, { element: el, baseRevision }] of this.pending) {
        if (baseRevision !== batch.baseRevision) break;
        const size = new Blob([JSON.stringify(el)]).size + 1;
        if (bytes + size > REST_LIMIT) {
          if (batch.elements.length) break;
          this.pending.delete(id);
          this.discarded.add(id);
          this.reportEdit(
            new Error(
              "An edit exceeds the 16 MiB save limit. Remove the oversized item and try again.",
            ),
          );
          continue;
        }
        bytes += size;
        batch.elements.push(el);
        this.pending.delete(id);
      }
      if (!batch.elements.length) {
        this.render();
        this.on.status("Connected");
        if (this.pending.size) this.transmit();
        return;
      }
      const wire = JSON.stringify(batch);
      this.flight = { batch, wire, bytes };
    }
    if (!this.flight) return;
    const flight = this.flight;
    if (flight.bytes > WS_LIMIT) {
      this.enqueue(() => this.fallback(flight));
    } else {
      socket.send(flight.wire);
      clearTimeout(this.ackTimer);
      this.ackTimer = setTimeout(() => socket.close(), 10_000);
    }
  }

  private async fallback(flight: Flight) {
    if (this.stopped || this.flight !== flight) return;
    clearTimeout(this.ackTimer);
    try {
      const response = await request(`${this.url}/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: flight.wire,
      });
      await this.accept(ack.parse(await response.json()));
    } catch (error) {
      if (error instanceof RequestError && [400, 409, 413].includes(error.status)) {
        await this.rejectFlight(error);
      } else {
        this.socket?.close();
        if (!(error instanceof RequestError && error.status === 429)) this.report(error);
      }
    }
  }

  private async rejectFlight(error: unknown) {
    if (this.stopped) return;
    clearTimeout(this.ackTimer);
    this.discardFlight();
    this.reportEdit(error);
    await this.refresh();
    if (this.stopped) return;
    this.on.status(this.pending.size ? "Saving…" : "Connected");
    this.transmit();
  }

  private discardFlight(accepted: readonly string[] = []) {
    const saved = new Set(accepted);
    for (const el of this.flight?.batch.elements ?? []) {
      if (!saved.has(el.id) && !this.pending.has(el.id)) this.discarded.add(el.id);
    }
    this.flight = undefined;
  }

  private async accept(response: Ack) {
    if (this.stopped || this.flight?.batch.batchId !== response.batchId) return;
    clearTimeout(this.ackTimer);
    this.capture();
    if (response.revision > this.revision + (response.replayed ? 0 : 1)) {
      await this.refresh(response.accepted);
      if (this.stopped) return;
    } else {
      if (response.revision >= this.revision) {
        this.currentRevision = response.revision;
        for (const el of response.canonicalElements) this.canonical.set(el.id, el);
        this.rebasePendingRestores();
      }
      this.discardFlight(response.accepted);
      this.render();
    }
    this.on.status(this.pending.size ? "Saving…" : "Connected");
    this.transmit();
  }

  private rebasePendingRestores() {
    // The local undo can precede both the ACK and the snapshot of its own delete.
    for (const sent of this.flight?.batch.elements ?? []) {
      if (!sent.isDeleted) continue;
      const current = this.canonical.get(sent.id);
      const pending = this.pending.get(sent.id);
      if (
        current?.isDeleted &&
        current.deletedRevision !== undefined &&
        current.version === sent.version &&
        current.versionNonce === sent.versionNonce &&
        pending &&
        !pending.element.isDeleted &&
        pending.element.version > current.version
      ) {
        pending.baseRevision = Math.max(pending.baseRevision, current.deletedRevision);
      }
    }
  }

  private update(elements: readonly Element[]) {
    for (const el of elements) this.canonical.set(el.id, el);
    this.render();
  }
}
