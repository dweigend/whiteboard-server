import type { AgentSession } from "@whiteboard/shared";
import { type Ref, useEffect, useRef, useState } from "react";
import { Monogram, boardWork } from "./agents";
import { type Pin, queueOrder } from "./comments";
import {
  type Dispatch,
  dispatchTask,
  handoffKey,
  jsonTarget,
  useDispatchRefresh,
} from "./dispatch";
import { Floating } from "./floating";
import { Icon } from "./icons";
import type { Draft, TaskContext } from "./outbox";
import { pinIcon, pinStatus } from "./pins";
import { PromptField } from "./prompt";
import { ErrorText, Time, useAction, useDraft } from "./ui";

/** Every task on the board at a glance. */
export function Queue({
  context,
  pins,
  drafts,
  dispatches,
  sending,
  error,
  workspaceError,
  hideDone,
  onHideDone,
  onSelect,
  onAsk,
  onReload,
  onAssign,
  onRefresh,
  onClose,
}: {
  context: TaskContext;
  pins: readonly Pin[] | undefined;
  drafts: readonly Draft[];
  dispatches: Readonly<Record<string, Dispatch>>;
  sending: ReadonlySet<string>;
  error: string;
  workspaceError: string;
  hideDone: boolean;
  onHideDone: (hide: boolean) => void;
  onSelect: (id: string) => void;
  onAsk: (body: string) => void;
  onReload: () => Promise<void>;
  onAssign: (agent: AgentSession | null) => Promise<void>;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}) {
  const { boardId, editor } = context;
  const [picking, setPicking] = useState(false);
  const row = useRef<HTMLButtonElement>(null);
  const [body, setBody] = useDraft(`board-task:${boardId}`);
  const shown = pins && queueOrder(pins.filter(({ status }) => !hideDone || status !== "done"));
  const done = pins?.some(({ status }) => status === "done");

  function closePicker() {
    setPicking(false);
    // With the focus on the page, the Delete key would delete the selected elements.
    row.current?.focus({ preventScroll: true });
  }

  return (
    <Floating
      api={editor.api}
      className="queue"
      target={undefined}
      title="AI tasks"
      onClose={onClose}
      onEscape={picking ? closePicker : onClose}
    >
      <AgentRow
        ref={row}
        context={context}
        pins={pins}
        dispatches={dispatches}
        sending={sending}
        picking={picking}
        onToggle={() => (picking ? closePicker() : setPicking(true))}
      />
      {picking ? (
        <AgentPicker
          context={context}
          error={workspaceError}
          onAssign={onAssign}
          onRefresh={onRefresh}
          onDone={closePicker}
        />
      ) : (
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
      )}
      <PromptField
        api={editor.api}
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

/** The agent that gets the tasks of this board, and what it is doing with them. */
function AgentRow({
  ref,
  context,
  pins,
  dispatches,
  sending,
  picking,
  onToggle,
}: {
  ref: Ref<HTMLButtonElement>;
  context: TaskContext;
  pins: readonly Pin[] | undefined;
  dispatches: Readonly<Record<string, Dispatch>>;
  sending: ReadonlySet<string>;
  picking: boolean;
  onToggle: () => void;
}) {
  const { boardId, board, targets, agents, report } = context;
  const agentId = board?.agentId;
  const agent = agents?.find(({ id }) => id === agentId);
  const handoff = agentId ? handoffKey(boardId, agentId) : undefined;
  const work = boardWork(pins ?? [], dispatches, sending, agentId, handoff);
  const unreached = work?.type === "unreached" ? work : undefined;
  useDispatchRefresh(boardId, unreached?.id, unreached?.dispatch.state, report);

  let name = "Loading agent…";
  if (agent) name = agent.name;
  else if (agentId) name = "Unknown agent";
  // Without an agent, tasks still go to a webhook if there is one.
  else if (board && targets) name = jsonTarget(board, targets) ? "Default agent" : "No agent";

  return (
    <div className="agent-row">
      <button
        ref={ref}
        type="button"
        className="agent-toggle"
        aria-expanded={picking}
        title={agent ? [agent.group, agent.name].filter(Boolean).join(" · ") : undefined}
        disabled={!board || !agents}
        onClick={onToggle}
      >
        <Monogram agent={agent} />
        {agent?.group && <span className="tag">{agent.group}</span>}
        <span className="agent-name">{name}</span>
        <span className="sr-only">Change agent</span>
      </button>
      {work?.type === "working" && (
        <span className="agent-work" data-status="working">
          Working
        </span>
      )}
      {work?.type === "queued" && <span className="agent-work">{work.count} queued</span>}
      {unreached && (
        <button
          type="button"
          className="agent-work"
          data-status="unreached"
          title={`${unreached.dispatch.error} Click to try again.`.trim()}
          aria-label="Not reached. Try again"
          onClick={() =>
            void dispatchTask(
              boardId,
              unreached.id,
              unreached.dispatch,
              report,
              board,
              targets,
              agents,
            )
          }
        >
          <Icon name="retry" />
          Not reached
        </button>
      )}
      {agent?.link && (
        <a
          className="icon-button"
          href={agent.link}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open ${agent.name}`}
          title={`Open ${agent.name}`}
        >
          <Icon name="external" />
        </a>
      )}
      <Icon name="chevron" />
    </div>
  );
}

/** Takes the place of the tasks until the operator picks an agent. */
function AgentPicker({
  context: { board, targets = [], agents = [] },
  error: loadError,
  onAssign,
  onRefresh,
  onDone,
}: {
  context: TaskContext;
  error: string;
  onAssign: (agent: AgentSession | null) => Promise<void>;
  onRefresh: () => Promise<void>;
  onDone: () => void;
}) {
  const { error, run } = useAction();
  const agentId = board?.agentId ?? null;
  const fallback = board && jsonTarget(board, targets);

  // There are no live events for agents that don't work on this board.
  useEffect(() => {
    void onRefresh();
  }, [onRefresh]);

  async function pick(agent: AgentSession | null) {
    if ((agent?.id ?? null) === agentId || (await run(() => onAssign(agent)))) onDone();
  }

  return (
    <div className="floating-scroll">
      {loadError && (
        <div className="notice">
          <ErrorText>{loadError}</ErrorText>
          <button type="button" className="button" onClick={onRefresh}>
            Try again
          </button>
        </div>
      )}
      <ErrorText>{error}</ErrorText>
      {!agents.length && !loadError && (
        <p className="notice">Agents appear here after they register with this server.</p>
      )}
      <ul className="tasks" aria-label="Agents">
        {agents.map((agent) => (
          <li key={agent.id}>
            <button
              type="button"
              className="task"
              aria-pressed={agent.id === agentId}
              title={agent.name}
              onClick={() => pick(agent)}
            >
              <Monogram agent={agent} />
              {agent.group && <span className="tag">{agent.group}</span>}
              <span className="task-body">{agent.name}</span>
              <span className="hint">
                {agent.id === agentId ? <Icon name="check" /> : <Time value={agent.updatedAt} />}
              </span>
            </button>
          </li>
        ))}
        <li>
          <button
            type="button"
            className="task"
            aria-pressed={agentId === null}
            onClick={() => pick(null)}
          >
            <Monogram agent={undefined} />
            <span className="task-body">No agent</span>
            <span className="hint">
              {agentId === null ? <Icon name="check" /> : fallback && `Uses ${fallback.name}`}
            </span>
          </button>
        </li>
      </ul>
    </div>
  );
}
