import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { Pin } from "./comments";
import type { Dispatch } from "./dispatch";
import { useScene } from "./floating";
import { Icon, type IconName } from "./icons";
import type { Draft } from "./outbox";
import { referenceName } from "./references";
import { type Point, anchorPoint, referenceOf, targetPoint } from "./scene";

export const statuses = {
  open: { label: "Queued", icon: "spark" },
  working: { label: "Working", icon: "spark" },
  done: { label: "Done", icon: "check" },
  failed: { label: "Failed", icon: "alert" },
} as const;

export const pinIcon = ({ kind, status }: Pick<Pin, "kind" | "status">): IconName =>
  kind === "note" && status === "open" ? "comment" : statuses[status].icon;

/** Notes have the same statuses as tasks, but nothing works on them. */
export const pinStatus = ({ kind, status }: Pick<Pin, "kind" | "status">) =>
  kind === "note" ? (status === "done" ? "Resolved" : "Note") : statuses[status].label;

export const needsRetry = (dispatch: Dispatch | undefined) =>
  dispatch?.state === "failed" || dispatch?.state === "unsent" || dispatch?.state === "unconfirmed";

/** Everything that marks a place on the board: tasks, notes, drafts and reference frames. */
export function Pins({
  api,
  pins,
  drafts,
  dispatches,
  sending,
  active,
  composing,
  onSelect,
}: {
  api: ExcalidrawImperativeAPI;
  pins: readonly Pin[];
  drafts: readonly Draft[];
  dispatches: Readonly<Record<string, Dispatch>>;
  sending: ReadonlySet<string>;
  active: string | undefined;
  /** Where the pin of the task that is being written will be. */
  composing: Point | undefined;
  onSelect: (id: string) => void;
}) {
  const { elements, zoom, toScreen } = useScene(api);
  const stacked = new Map<string, number>();
  const position = (point: Point) => {
    const key = `${Math.round(point.x)}:${Math.round(point.y)}`;
    const index = stacked.get(key) ?? 0;
    stacked.set(key, index + 1);
    const { x, y } = toScreen(point);
    return { transform: `translate(${x + index * 22}px, ${y}px)` };
  };

  return (
    <div className="pins">
      {elements.map((el) => {
        const reference = referenceOf(el);
        if (!reference) return null;
        const { x, y } = toScreen({ x: el.x + el.width, y: el.y });
        return (
          <span
            key={el.id}
            className="reference-badge"
            data-small={el.width * zoom < 220 || undefined}
            style={{ transform: `translate(calc(${x}px - 100%), calc(${y}px - 100% - 4px))` }}
          >
            <Icon name="reference" />
            <span>{reference.label || referenceName(reference.role)}</span>
          </span>
        );
      })}
      {/* Oldest first, so that tabbing follows the queue. */}
      {[...pins].reverse().map((pin) => {
        const point = anchorPoint(elements, pin);
        if (!point) return null;
        const retry = [pin, ...pin.replies].some(
          ({ id }) => needsRetry(dispatches[id]) && !sending.has(id),
        );
        return (
          <button
            key={pin.id}
            type="button"
            className="pin"
            style={position(point)}
            data-kind={pin.kind}
            data-status={pin.status}
            data-orphaned={pin.orphaned || undefined}
            data-retry={retry || undefined}
            aria-pressed={pin.id === active}
            aria-label={`${pinStatus(pin)}: ${pin.body}${retry ? " (not delivered)" : ""}`}
            onClick={() => onSelect(pin.id)}
          >
            <span>
              <Icon name={pinIcon(pin)} />
            </span>
          </button>
        );
      })}
      {drafts.map((draft) => {
        const point = targetPoint(elements, draft.target);
        if (!point) return null;
        return (
          <button
            key={draft.id}
            type="button"
            className="pin"
            style={position(point)}
            data-kind="ai_task"
            data-status={draft.error ? "failed" : "saving"}
            aria-pressed={draft.id === active}
            aria-label={`${draft.error ? "Not saved" : "Saving"}: ${draft.body}`}
            onClick={() => onSelect(draft.id)}
          >
            <span>
              <Icon name={draft.error ? "alert" : "spark"} />
            </span>
          </button>
        );
      })}
      {composing && (
        <div className="pin" data-status="new" style={position(composing)}>
          <span>
            <Icon name="spark" />
          </span>
        </div>
      )}
    </div>
  );
}
