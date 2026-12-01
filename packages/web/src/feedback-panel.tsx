import type { BoardMetadata, FeedbackDelivery, FeedbackTarget } from "@whiteboard/shared";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { listDeliveries, retryFeedback, sendFeedback } from "./api";
import type { Editor, View } from "./canvas";
import type { Thread } from "./comments";
import { Icon } from "./icons";
import { screenshot } from "./scene";
import { RequestError } from "./sync";
import { ErrorText, IconButton, Segments, Time, useAction, useDraft, useReport } from "./ui";

const statuses = {
  delivered: { label: "Delivered", icon: "check" },
  failed: { label: "Failed", icon: "alert" },
  pending: { label: "Pending", icon: "clock" },
} as const;

export function FeedbackPanel({
  hidden,
  session,
  boardId,
  board,
  targets,
  editor,
  view,
  revision,
  threads,
  onClose,
}: {
  hidden: boolean;
  /** Changes after each sign-in so that the history reloads. */
  session: number;
  boardId: string;
  board: BoardMetadata | undefined;
  targets: FeedbackTarget[] | undefined;
  editor: Editor | undefined;
  view: View;
  revision: number;
  threads: Thread[] | undefined;
  onClose: () => void;
}) {
  const report = useReport();
  const [note, setNote, clearSentNote] = useDraft(`feedback:${boardId}`);
  const [chosen, setChosen] = useState<string>();
  const [capture, setCapture] = useState<"board" | "selection" | "none">("board");
  const [step, setStep] = useState("");
  const [receipt, setReceipt] = useState<FeedbackDelivery>();
  const [deliveries, setDeliveries] = useState<FeedbackDelivery[]>();
  const [historyError, setHistoryError] = useState("");
  const { pending, error, run } = useAction();
  const turn = useRef(0);

  const configured = (id?: string | null) => targets?.find((target) => target.id === id);
  const target =
    configured(chosen) ??
    configured(board?.feedbackTargetId) ??
    (targets?.length === 1 ? targets[0] : undefined);
  const selected = view.selectedIds.length;
  const scope = view.empty ? "none" : capture === "selection" && !selected ? "board" : capture;
  const open = threads?.filter(({ resolved }) => !resolved).length ?? 0;
  const resolved = (threads?.length ?? 0) - open;

  const refresh = useCallback(async () => {
    const current = ++turn.current;
    try {
      const list = await listDeliveries(boardId);
      if (current !== turn.current) return;
      setDeliveries(list);
      setHistoryError("");
    } catch (failure) {
      if (current === turn.current) setHistoryError(report(failure));
    }
  }, [boardId, report]);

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

  /**
   * Captures and sends one board revision. Returns undefined if the board
   * changed in the meantime, so that the screenshot never shows another revision.
   */
  async function attempt({ api, sync }: Editor, targetId: string) {
    setStep("Saving board…");
    if (!(await sync.flush())) {
      throw new Error(
        "Some edits aren't saved yet. Wait for the connection, or undo the edit that can't be saved, and send again.",
      );
    }
    const expectedRevision = sync.revision;
    const live = new Set<string>(api.getSceneElements().map(({ id }) => id));
    const selectedIds = view.selectedIds.filter((id) => live.has(id));
    let image: Blob | undefined;
    if (scope !== "none") {
      setStep("Creating screenshot…");
      image = await screenshot(api, scope === "selection" ? selectedIds : undefined);
      // Local edits or deferred remote updates can desynchronize the screenshot.
      sync.capture();
      if (sync.unsaved || sync.hasDeferred || sync.revision !== expectedRevision) return;
      if (!image) {
        throw new Error(
          "The elements to capture were deleted. Choose another screenshot option and send again.",
        );
      }
    }
    setStep("Sending…");
    try {
      return await sendFeedback(
        boardId,
        { targetId, note: note.trim(), selectedIds, expectedRevision },
        image,
      );
    } catch (failure) {
      if (failure instanceof RequestError && failure.status === 409) return;
      throw failure;
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!editor || !target) return;
    setReceipt(undefined);
    await run(async () => {
      if (selected > 4096) throw new Error("Select no more than 4,096 elements.");
      try {
        let result = await attempt(editor, target.id);
        if (!result) {
          setStep("Updating board…");
          await editor.sync.resync();
          result = await attempt(editor, target.id);
        }
        if (!result) {
          throw new Error(
            "The board changed while your message was being prepared, so it wasn't sent. Check the board and send again.",
          );
        }
        setReceipt(result);
        if (result.status === "delivered") clearSentNote(note);
      } finally {
        setStep("");
        await refresh();
      }
    });
  }

  return (
    <aside className="dock panel" aria-label="Send to agent" hidden={hidden}>
      <header className="dock-header">
        <h2>Send to agent</h2>
        <IconButton icon="close" label="Close send to agent" onClick={onClose} />
      </header>
      <div className="dock-scroll">
        {targets && !targets.length ? (
          <div className="notice">
            <p>No agent targets are set up.</p>
            <p>
              Add one to <code>FEEDBACK_TARGETS_JSON</code> on the server, then restart it.
            </p>
          </div>
        ) : (
          <form className="feedback-form" onSubmit={submit}>
            <label className="field">
              <span>Target</span>
              <select
                required
                value={target?.id ?? ""}
                onChange={(event) => setChosen(event.target.value)}
              >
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
            <label className="field">
              <span>Note</span>
              <textarea
                value={note}
                rows={4}
                maxLength={8192}
                placeholder="What should the agent do?"
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
            <div className="field">
              <span>Screenshot</span>
              <Segments
                label="Screenshot"
                value={scope}
                onChange={setCapture}
                options={[
                  { value: "board", label: "Board", disabled: view.empty },
                  { value: "selection", label: "Selection", disabled: !selected },
                  { value: "none", label: "None" },
                ]}
              />
            </div>
            <div className="included">
              <h3>Included</h3>
              <dl>
                <dt>Selected elements</dt>
                <dd>{selected}</dd>
                <dt>Comment threads</dt>
                <dd>
                  {open} open{resolved > 0 && `, ${resolved} resolved`}
                </dd>
                <dt>Board revision</dt>
                <dd>{revision}</dd>
              </dl>
            </div>
            <button
              type="submit"
              className="button primary wide"
              disabled={!editor || !target || pending}
            >
              <Icon name="send" />
              {step || "Send to agent"}
            </button>
            <ErrorText>{error}</ErrorText>
            <output className="receipt" data-status={receipt?.status}>
              {receipt?.status === "delivered" &&
                `Delivered to ${configured(receipt.targetId)?.name ?? receipt.targetId}.`}
              {receipt?.status === "failed" &&
                "Delivery failed. Your message is saved below, where you can retry it."}
            </output>
          </form>
        )}
        <section className="history" aria-label="Recent deliveries">
          <h3>Recent deliveries</h3>
          {historyError && (
            <div className="notice">
              <ErrorText>{historyError}</ErrorText>
              <button type="button" className="button" onClick={refresh}>
                Try again
              </button>
            </div>
          )}
          {!deliveries && !historyError && <p className="notice">Loading deliveries…</p>}
          {deliveries && !deliveries.length && <p className="notice">Nothing sent yet.</p>}
          <ol>
            {deliveries?.map((delivery) => (
              <Delivery
                key={delivery.deliveryId}
                delivery={delivery}
                name={configured(delivery.targetId)?.name ?? delivery.targetId}
                onRetried={(result) => {
                  if (result.deliveryId === receipt?.deliveryId) setReceipt(result);
                }}
                refresh={refresh}
              />
            ))}
          </ol>
        </section>
      </div>
    </aside>
  );
}

function Delivery({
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
  const { label, icon } = statuses[delivery.status];

  const retry = () =>
    run(async () => {
      try {
        onRetried(await retryFeedback(boardId, deliveryId));
      } finally {
        await refresh();
      }
    });

  return (
    <li className="delivery" data-status={delivery.status}>
      <div className="delivery-header">
        <span className={`delivery-status ${delivery.status}`}>
          <Icon name={icon} />
          {label}
        </span>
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
    </li>
  );
}
