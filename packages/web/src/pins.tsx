import { viewportCoordsToSceneCoords } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useEffect, useReducer } from "react";
import type { Thread } from "./comments";
import { anchorPoint } from "./scene";

export type Point = { x: number; y: number };

export function CommentPins({
  api,
  threads,
  active,
  draft,
  onSelect,
}: {
  api: ExcalidrawImperativeAPI;
  threads: readonly Thread[];
  active?: string;
  draft?: Point;
  onSelect: (thread: Thread) => void;
}) {
  const [, redraw] = useReducer((count: number) => count + 1, 0);

  useEffect(() => {
    let frame = 0;
    const schedule = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        redraw();
      });
    };
    const unsubscribe = [api.onChange(schedule), api.onScrollChange(schedule)];
    return () => {
      for (const stop of unsubscribe) stop();
      cancelAnimationFrame(frame);
    };
  }, [api]);

  const { scrollX, scrollY, zoom } = api.getAppState();
  const elements = api.getSceneElements();
  const stacked = new Map<string, number>();
  const position = ({ x, y }: Point, offset = 0) => ({
    transform: `translate(${(x + scrollX) * zoom.value + offset}px, ${(y + scrollY) * zoom.value}px)`,
  });

  return (
    <div className="pins">
      {threads.map((thread) => {
        const point = anchorPoint(elements, thread);
        if (!point) return null;
        const key = `${point.x}:${point.y}`;
        const index = stacked.get(key) ?? 0;
        stacked.set(key, index + 1);
        return (
          <button
            key={thread.threadId}
            type="button"
            className="pin"
            style={position(point, index * 26)}
            data-resolved={thread.resolved || undefined}
            data-orphaned={thread.orphaned || undefined}
            aria-pressed={thread.threadId === active}
            aria-label={`Show comment ${thread.number}`}
            onClick={() => onSelect(thread)}
          >
            <span>{thread.number}</span>
          </button>
        );
      })}
      {draft && (
        <div className="pin draft" style={position(draft)}>
          <span>+</span>
        </div>
      )}
    </div>
  );
}

export function PointPicker({
  api,
  onPick,
  onCancel,
}: {
  api: ExcalidrawImperativeAPI;
  onPick: (point: Point) => void;
  onCancel: () => void;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCancel]);

  return (
    <div
      className="point-picker"
      onPointerUp={({ clientX, clientY }) =>
        onPick(viewportCoordsToSceneCoords({ clientX, clientY }, api.getAppState()))
      }
    >
      <div className="point-hint" onPointerUp={(event) => event.stopPropagation()}>
        Select a point on the board
        <button type="button" className="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
