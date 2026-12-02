import { viewportCoordsToSceneCoords } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { AgentSession } from "@whiteboard/shared";
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { Monogram } from "./agents";
import { Floating, useScene } from "./floating";
import { Icon } from "./icons";
import { PromptField } from "./prompt";
import { type Target, elementAt, targetBounds, targetLabel } from "./scene";
import { useDraft, useEscape } from "./ui";

/** How close to a line a click has to be, in pixels. */
const TOLERANCE = 10;

export const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

export function useBoardShortcut(key: string, enabled: boolean, onToggle: () => void) {
  const toggle = useRef(onToggle);
  useEffect(() => {
    toggle.current = onToggle;
  });
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key.toLowerCase() !== key || !event.shiftKey || event.repeat) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      // The canvas can't be reached behind a dialog, so neither can its shortcuts.
      if (isTyping(event.target) || document.querySelector("dialog[open], .excalidraw .Modal"))
        return;
      event.preventDefault();
      event.stopPropagation();
      toggle.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, key]);
}

/** Covers the board, but not Excalidraw's controls, until a click picks a place. */
export function Placement({
  api,
  onPlace,
  onCancel,
}: {
  api: ExcalidrawImperativeAPI;
  onPlace: (target: Target) => void;
  onCancel: () => void;
}) {
  const { elements, zoom, toScreen } = useScene(api);
  const [pointer, setPointer] = useState<{ x: number; y: number }>();
  const layer = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Any other tool takes over from the pen.
    api.setActiveTool({ type: "selection" });
    return api.onChange((_, { activeTool }) => {
      if (activeTool.type !== "selection") onCancel();
    });
  }, [api, onCancel]);

  useEscape(true, onCancel);

  useEffect(() => {
    const element = layer.current;
    // Scrolling and zooming still belong to the board. React's wheel listener is passive.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      document
        .querySelector(".excalidraw canvas.interactive")
        ?.dispatchEvent(new WheelEvent("wheel", event));
    };
    element?.addEventListener("wheel", onWheel, { passive: false });
    return () => element?.removeEventListener("wheel", onWheel);
  }, []);

  const hovered = pointer && elementAt(elements, pointer, TOLERANCE / zoom);
  const outline = hovered && targetBounds(elements, { type: "element", elementId: hovered.id });
  const start = outline && toScreen(outline);
  const ghost = pointer && toScreen(pointer);
  const sceneOf = ({ clientX, clientY }: { clientX: number; clientY: number }) =>
    viewportCoordsToSceneCoords({ clientX, clientY }, api.getAppState());

  return (
    <>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: a place on the board needs a pointer. With a keyboard, select an element first. */}
      <div
        ref={layer}
        className="placement"
        onPointerMove={(event: PointerEvent) =>
          setPointer(event.pointerType === "touch" ? undefined : sceneOf(event))
        }
        onPointerLeave={() => setPointer(undefined)}
        // Unlike a pointer event, a click never ends a pinch or a long drag.
        onClick={(event) => {
          const point = sceneOf(event);
          const element = elementAt(api.getSceneElements(), point, TOLERANCE / zoom);
          onPlace(
            element ? { type: "element", elementId: element.id } : { type: "point", ...point },
          );
        }}
      >
        {outline && start && (
          <div
            className="placement-outline"
            style={{
              transform: `translate(${start.x - 4}px, ${start.y - 4}px)`,
              width: outline.width * zoom + 8,
              height: outline.height * zoom + 8,
            }}
          />
        )}
        {ghost && (
          <div
            className="pin"
            data-status="new"
            style={{ transform: `translate(${ghost.x}px, ${ghost.y}px)` }}
          >
            <span>
              <Icon name="spark" />
            </span>
          </div>
        )}
      </div>
      <output className="surface placement-hint">
        Choose where the AI should work
        <button type="button" className="button quiet" onClick={onCancel}>
          Cancel
        </button>
      </output>
    </>
  );
}

export function Composer({
  api,
  boardId,
  agent,
  target,
  onSubmit,
  onClose,
}: {
  api: ExcalidrawImperativeAPI;
  boardId: string;
  agent: AgentSession | undefined;
  target: Target;
  onSubmit: (body: string) => void;
  onClose: () => void;
}) {
  // Text survives closing the composer, so that moving the pin doesn't mean starting over.
  const [body, setBody] = useDraft(`task:${boardId}`);
  const elements = api.getSceneElements();
  return (
    <Floating
      api={api}
      className="composer"
      target={targetBounds(elements, target)}
      pin={target.type === "point"}
      badge={agent && <Monogram agent={agent} label={agent.name} />}
      title="Ask AI"
      hint={targetLabel(elements, target)}
      onClose={onClose}
    >
      <PromptField
        autoFocus
        api={api}
        value={body}
        label="Task for the AI"
        placeholder="What should change here?"
        submitLabel="Add to queue"
        onChange={setBody}
        onSubmit={(text) => {
          setBody("");
          onSubmit(text);
        }}
      />
    </Floating>
  );
}
