import type { AgentSession } from "@whiteboard/shared";
import type { CSSProperties } from "react";
import type { Pin } from "./comments";
import { type Dispatch, canRetry, isFor } from "./dispatch";
import { Icon } from "./icons";

/** Kinds can share a hue, so there are as many as look different. A prime mixes them best. */
const HUES = 11;

/** Two letters and a color that only depend on the text, so one kind always looks the same. */
export function monogram(text: string) {
  const [first, second = ""] = text.normalize("NFC").match(/[\p{L}\p{N}]/gu) ?? [];
  if (!first) return;
  let hash = 0;
  for (const letter of text.normalize("NFC").trim().toLowerCase()) {
    hash = (hash * 31 + (letter.codePointAt(0) ?? 0)) >>> 0;
  }
  return {
    text: first.toUpperCase() + second.toLowerCase(),
    // From orange to pink, which leaves out the red of errors.
    hue: 45 + (hash % HUES) * 30,
  };
}

/** Agents don't have to give a kind, but they always have a name. */
export const agentMonogram = ({ kind, name }: Pick<AgentSession, "kind" | "name">) =>
  monogram(kind ?? "") ?? monogram(name);

/** With a label, it stands alone. Otherwise, the name of the agent is next to it. */
export function Monogram({
  agent,
  label,
}: { agent: Pick<AgentSession, "kind" | "name"> | undefined; label?: string }) {
  const mark = agent && agentMonogram(agent);
  return (
    <span
      className="monogram"
      style={mark && ({ "--hue": mark.hue } as CSSProperties)}
      title={label}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      {mark?.text ?? <Icon name="agent" />}
    </span>
  );
}

export type BoardWork =
  | { type: "working" }
  | { type: "queued"; count: number }
  | { type: "unreached"; id: string; dispatch: Dispatch };

/**
 * What the agent is doing on this board. An agent that works has been reached, whatever
 * happened to a webhook. Otherwise, the latest delivery for an open task decides.
 */
export function boardWork(
  pins: readonly Pick<Pin, "id" | "kind" | "status" | "replies">[],
  dispatches: Readonly<Record<string, Dispatch>>,
  sending: ReadonlySet<string>,
  /** The current agent, or null without one. */
  agentId: string | null | undefined,
  /** The delivery that told the current agent about the tasks of an earlier one. */
  handoff?: string,
): BoardWork | undefined {
  const tasks = pins.filter(({ kind }) => kind === "ai_task");
  if (tasks.some(({ status }) => status === "working")) return { type: "working" };
  const open = tasks.filter(({ status }) => status === "open");
  if (!open.length) return;
  const ids = new Set(open.flatMap(({ id, replies }) => [id, ...replies.map((r) => r.id)]));
  if (handoff) ids.add(handoff);
  // Saving a dispatch moves it to the end. Those for earlier agents say nothing about this one.
  const latest = Object.entries(dispatches)
    .filter(([id, dispatch]) => ids.has(id) && isFor(dispatch, agentId))
    .at(-1);
  if (latest) {
    const [id, dispatch] = latest;
    if (canRetry(dispatch, agentId) && !sending.has(id)) return { type: "unreached", id, dispatch };
  }
  return { type: "queued", count: open.length };
}
