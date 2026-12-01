import type { BoardMetadata, FeedbackDelivery, FeedbackTarget } from "@whiteboard/shared";
import { type FormEvent, useState } from "react";
import { sendFeedback } from "./api";
import type { Editor, View } from "./canvas";
import type { Thread } from "./comments";
import {
  Delivery,
  NoTargets,
  ScopeField,
  TargetSelect,
  sendRevision,
  targetName,
  useDeliveries,
  useScope,
  useTarget,
} from "./delivery";
import { Icon } from "./icons";
import { ErrorText, IconButton, useAction, useDraft } from "./ui";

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
  const [note, setNote, clearSentNote] = useDraft(`feedback:${boardId}`);
  const { target, setTarget } = useTarget(board, targets);
  const [scope, setScope] = useScope(view);
  const [step, setStep] = useState("");
  const [receipt, setReceipt] = useState<FeedbackDelivery>();
  const history = useDeliveries(boardId, hidden, session);
  const { deliveries, refresh } = history;
  const { pending, error, run } = useAction();

  const open = threads?.filter(({ resolved }) => !resolved).length ?? 0;
  const resolved = (threads?.length ?? 0) - open;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!editor || !target) return;
    setReceipt(undefined);
    await run(async () => {
      try {
        const result = await sendRevision(
          editor,
          { selectedIds: view.selectedIds, scope, onStep: setStep },
          ({ image, ...capture }) =>
            sendFeedback(boardId, { targetId: target.id, note: note.trim(), ...capture }, image),
        );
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
          <NoTargets />
        ) : (
          <form className="feedback-form" onSubmit={submit}>
            <TargetSelect board={board} targets={targets} target={target} onChange={setTarget} />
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
            <ScopeField view={view} scope={scope} onChange={setScope} />
            <div className="included">
              <h3>Included</h3>
              <dl>
                <dt>Selected elements</dt>
                <dd>{view.selectedIds.length}</dd>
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
                `Delivered to ${targetName(targets, receipt.targetId)}.`}
              {receipt?.status === "failed" &&
                "Delivery failed. Your message is saved below, where you can retry it."}
            </output>
          </form>
        )}
        <section className="history" aria-label="Recent deliveries">
          <h3>Recent deliveries</h3>
          {history.error && (
            <div className="notice">
              <ErrorText>{history.error}</ErrorText>
              <button type="button" className="button" onClick={refresh}>
                Try again
              </button>
            </div>
          )}
          {!deliveries && !history.error && <p className="notice">Loading deliveries…</p>}
          {deliveries && !deliveries.length && <p className="notice">Nothing sent yet.</p>}
          <ol>
            {deliveries?.map((delivery) => (
              <li key={delivery.deliveryId}>
                <Delivery
                  delivery={delivery}
                  name={targetName(targets, delivery.targetId)}
                  onRetried={(result) => {
                    if (result.deliveryId === receipt?.deliveryId) setReceipt(result);
                  }}
                  refresh={refresh}
                />
              </li>
            ))}
          </ol>
        </section>
      </div>
    </aside>
  );
}
