import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { type Pin, queueOrder } from "./comments";
import { Floating } from "./floating";
import { Icon } from "./icons";
import { PromptField } from "./magic-pen";
import type { Draft } from "./outbox";
import { pinIcon, pinStatus } from "./pins";
import { ErrorText, useDraft } from "./ui";

/** Every task on the board at a glance. */
export function Queue({
  api,
  boardId,
  pins,
  drafts,
  error,
  hideDone,
  onHideDone,
  onSelect,
  onAsk,
  onReload,
  onClose,
}: {
  api: ExcalidrawImperativeAPI;
  boardId: string;
  pins: readonly Pin[] | undefined;
  drafts: readonly Draft[];
  error: string;
  hideDone: boolean;
  onHideDone: (hide: boolean) => void;
  onSelect: (id: string) => void;
  onAsk: (body: string) => void;
  onReload: () => Promise<void>;
  onClose: () => void;
}) {
  const [body, setBody] = useDraft(`board-task:${boardId}`);
  const shown = pins && queueOrder(pins.filter(({ status }) => !hideDone || status !== "done"));
  const done = pins?.some(({ status }) => status === "done");

  return (
    <Floating api={api} className="queue" target={undefined} title="AI tasks" onClose={onClose}>
      <div className="floating-scroll">
        {error && (
          <div className="notice">
            <ErrorText>{error}</ErrorText>
            <button type="button" className="button" onClick={onReload}>
              Try again
            </button>
          </div>
        )}
        {!pins && !error && <p className="notice">Loading tasks…</p>}
        {pins && !pins.length && !drafts.length && (
          <div className="notice">
            <p>
              No tasks yet. Pick the Magic Pen (<kbd>Shift+M</kbd>), then click what the AI should
              work on.
            </p>
          </div>
        )}
        <ul className="tasks">
          {drafts.map((draft) => (
            <li key={draft.id}>
              <button type="button" className="task" onClick={() => onSelect(draft.id)}>
                <span className="task-icon" data-status={draft.error ? "failed" : "saving"}>
                  <Icon name={draft.error ? "alert" : "spark"} />
                </span>
                <span className="task-body">{draft.body}</span>
                <span className="hint">{draft.error ? "Not saved" : "Saving"}</span>
              </button>
            </li>
          ))}
          {shown?.map((pin) => (
            <li key={pin.id}>
              <button
                type="button"
                className="task"
                data-status={pin.status}
                onClick={() => onSelect(pin.id)}
              >
                <span className="task-icon" data-kind={pin.kind} data-status={pin.status}>
                  <Icon name={pinIcon(pin)} />
                </span>
                <span className="task-body">{pin.body}</span>
                <span className="hint">{pinStatus(pin)}</span>
              </button>
            </li>
          ))}
        </ul>
        {done && (
          <label className="check">
            <input
              type="checkbox"
              checked={hideDone}
              onChange={(event) => onHideDone(event.target.checked)}
            />
            Hide done pins
          </label>
        )}
      </div>
      <PromptField
        value={body}
        label="Ask about the whole board"
        placeholder="Ask about the whole board"
        submitLabel="Add to queue"
        onChange={setBody}
        onSubmit={(text) => {
          setBody("");
          onAsk(text);
        }}
      />
    </Floating>
  );
}
