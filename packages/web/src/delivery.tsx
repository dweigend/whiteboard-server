import type { BoardMetadata, FeedbackDelivery, FeedbackTarget } from "@whiteboard/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { listDeliveries, retryFeedback } from "./api";
import type { Editor, View } from "./canvas";
import { Icon } from "./icons";
import { SCREENSHOT_PADDING, pngSize, screenshot } from "./scene";
import { RequestError } from "./sync";
import { ErrorText, Segments, Time, useAction, useReport } from "./ui";

export type CaptureScope = "board" | "selection" | "none";
export type Capture = {
  selectedIds: string[];
  expectedRevision: number;
  screenshotScope: CaptureScope;
  pixelWidth?: number;
  pixelHeight?: number;
  padding?: number;
  image?: Blob;
};

type CaptureOptions = {
  selectedIds: readonly string[];
  scope: CaptureScope;
  onStep: (step: string) => void;
};

/**
 * Saves and captures one board revision. Returns undefined if the board changed
 * in the meantime, so that the screenshot never shows another revision.
 */
async function captureRevision(
  { api, sync }: Editor,
  { selectedIds, scope, onStep }: CaptureOptions,
): Promise<Capture | undefined> {
  onStep("Saving board…");
  if (!(await sync.flush())) {
    throw new Error(
      "Some edits aren't saved yet. Wait for the connection, or undo the edit that can't be saved, and send again.",
    );
  }
  const expectedRevision = sync.revision;
  const live = new Set<string>(api.getSceneElements().map(({ id }) => id));
  const selected = selectedIds.filter((id) => live.has(id));
  const capture = { selectedIds: selected, expectedRevision, screenshotScope: scope };
  if (scope === "none") return capture;
  onStep("Creating screenshot…");
  const image = await screenshot(api, scope === "selection" ? selected : undefined);
  // Local edits or deferred remote updates can desynchronize the screenshot.
  sync.capture();
  if (sync.unsaved || sync.hasDeferred || sync.revision !== expectedRevision) return;
  if (!image) {
    throw new Error(
      "The elements to capture were deleted. Choose another screenshot option and send again.",
    );
  }
  if (scope === "board") return { ...capture, image };
  return { ...capture, ...(await pngSize(image)), padding: SCREENSHOT_PADDING, image };
}

/** Sends one saved revision. If the board changes first, captures and sends it once more. */
export async function sendRevision<T>(
  editor: Editor,
  options: CaptureOptions,
  send: (capture: Capture) => Promise<T>,
): Promise<T> {
  const { selectedIds, onStep } = options;
  if (selectedIds.length > 4096) throw new Error("Select no more than 4,096 elements.");
  for (const again of [false, true]) {
    if (again) {
      onStep("Updating board…");
      await editor.sync.resync();
    }
    const capture = await captureRevision(editor, options);
    if (!capture) continue;
    onStep("Sending…");
    try {
      return await send(capture);
    } catch (failure) {
      if (!(failure instanceof RequestError && failure.status === 409)) throw failure;
    }
  }
  throw new Error(
    "The board changed while your message was being prepared, so it wasn't sent. Check the board and send again.",
  );
}

/** Chooses one of the targets. The default is the board's target, or else the only one. */
export function useTarget(board: BoardMetadata | undefined, targets: FeedbackTarget[] | undefined) {
  const [chosen, setChosen] = useState<string>();
  const configured = (id?: string | null) => targets?.find((target) => target.id === id);
  const target =
    configured(chosen) ??
    configured(board?.feedbackTargetId) ??
    (targets?.length === 1 ? targets[0] : undefined);
  return { target, setTarget: setChosen };
}

export const targetName = (targets: FeedbackTarget[] | undefined, id: string) =>
  targets?.find((target) => target.id === id)?.name ?? id;

export function useScope({ empty, selectedIds }: View) {
  const [capture, setScope] = useState<CaptureScope>("board");
  const scope: CaptureScope = empty
    ? "none"
    : capture === "selection" && !selectedIds.length
      ? "board"
      : capture;
  return [scope, setScope] as const;
}

/** The delivery history of a board. It updates while the panel is open. */
export function useDeliveries(boardId: string, hidden: boolean, session: number) {
  const report = useReport();
  const [deliveries, setDeliveries] = useState<FeedbackDelivery[]>();
  const [error, setError] = useState("");
  const turn = useRef(0);

  const refresh = useCallback(async () => {
    const current = ++turn.current;
    try {
      const list = await listDeliveries(boardId);
      if (current !== turn.current) return;
      setDeliveries(list);
      setError("");
    } catch (failure) {
      if (current === turn.current) setError(report(failure));
    }
  }, [boardId, report]);

  /** Shows a receipt immediately. A list that is still loading may predate it. */
  const record = useCallback((receipt: FeedbackDelivery) => {
    turn.current++;
    setDeliveries((list = []) => {
      const known = list.some(({ deliveryId }) => deliveryId === receipt.deliveryId);
      return known
        ? list.map((entry) => (entry.deliveryId === receipt.deliveryId ? receipt : entry))
        : [receipt, ...list];
    });
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new session reloads the history
  useEffect(() => {
    if (!hidden) void refresh();
  }, [hidden, refresh, session]);

  const waiting = deliveries?.some(({ status }) => status === "pending") ?? false;
  useEffect(() => {
    if (hidden || !waiting) return;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [hidden, waiting, refresh]);

  return { deliveries, error, refresh, record };
}

export function TargetSelect({
  board,
  targets,
  target,
  onChange,
}: {
  board: BoardMetadata | undefined;
  targets: FeedbackTarget[] | undefined;
  target: FeedbackTarget | undefined;
  onChange: (id: string) => void;
}) {
  return (
    <label className="field">
      <span>Target</span>
      <select required value={target?.id ?? ""} onChange={(event) => onChange(event.target.value)}>
        <option value="" disabled>
          {targets ? "Choose a target" : "Loading targets…"}
        </option>
        {targets?.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
            {id === board?.feedbackTargetId ? " (board default)" : ""}
          </option>
        ))}
      </select>
    </label>
  );
}

export function ScopeField({
  view,
  scope,
  onChange,
}: {
  view: View;
  scope: CaptureScope;
  onChange: (scope: CaptureScope) => void;
}) {
  return (
    <div className="field">
      <span>Screenshot</span>
      <Segments
        label="Screenshot"
        value={scope}
        onChange={onChange}
        options={[
          { value: "board", label: "Board", disabled: view.empty },
          { value: "selection", label: "Selection", disabled: !view.selectedIds.length },
          { value: "none", label: "None" },
        ]}
      />
    </div>
  );
}

export function NoTargets() {
  return (
    <div className="notice">
      <p>No agent targets are set up.</p>
      <p>
        Add one to <code>FEEDBACK_TARGETS_JSON</code> on the server, then restart it.
      </p>
    </div>
  );
}

const statuses = {
  delivered: { label: "Delivered", icon: "check" },
  failed: { label: "Failed", icon: "alert" },
  pending: { label: "Pending", icon: "clock" },
} as const;

export function DeliveryStatus({
  status,
  label = statuses[status].label,
}: { status: FeedbackDelivery["status"]; label?: string }) {
  return (
    <span className={`delivery-status ${status}`}>
      <Icon name={statuses[status].icon} />
      {label}
    </span>
  );
}

export function Delivery({
  delivery,
  name,
  onRetried,
  refresh,
}: {
  delivery: FeedbackDelivery;
  name: string;
  onRetried: (delivery: FeedbackDelivery) => void;
  refresh: () => Promise<void>;
}) {
  const { pending, error, run } = useAction();
  const { deliveryId, boardId, attempts, lastError, pngSha256, createdAt } = delivery;

  const retry = () =>
    run(async () => {
      try {
        onRetried(await retryFeedback(boardId, deliveryId));
      } finally {
        await refresh();
      }
    });

  return (
    <div className="delivery" data-status={delivery.status}>
      <div className="delivery-header">
        <DeliveryStatus status={delivery.status} />
        <Time value={createdAt} />
      </div>
      <p className="delivery-meta">
        <span>{name}</span>
        {attempts > 1 && <span>{attempts} attempts</span>}
        {pngSha256 && (
          <a href={`/api/assets/${pngSha256}`} target="_blank" rel="noreferrer">
            Screenshot
          </a>
        )}
      </p>
      {delivery.status === "failed" && (
        <div className="delivery-failure">
          {lastError && <p>{lastError}</p>}
          <button type="button" className="button" disabled={pending} onClick={retry}>
            <Icon name="retry" />
            {pending ? "Retrying…" : "Retry"}
          </button>
        </div>
      )}
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
