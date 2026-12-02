import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { Bounds } from "@whiteboard/shared";
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { IconButton, useEscape } from "./ui";

/** The bottom left corner of a pin marks its position. Matches the size in the stylesheet. */
const PIN_SIZE = 28;

/** Renders again, at most once per frame, when the board or its viewport changes. */
export function useScene(api: ExcalidrawImperativeAPI) {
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
  return {
    elements: api.getSceneElements(),
    zoom: zoom.value,
    toScreen: ({ x, y }: { x: number; y: number }) => ({
      x: (x + scrollX) * zoom.value,
      y: (y + scrollY) * zoom.value,
    }),
  };
}

export type Box = { left: number; top: number; right: number; bottom: number };
type Size = { width: number; height: number };

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

/** Puts a card beside its target, where it fits, and always inside the free area. */
export function placeBeside(target: Box, card: Size, area: Box, gap = 12) {
  const centered = clamp(
    (target.left + target.right - card.width) / 2,
    area.left,
    area.right - card.width,
  );
  const level = clamp(target.top, area.top, area.bottom - card.height);
  const options = [
    { left: target.right + gap, top: level },
    { left: target.left - gap - card.width, top: level },
    { left: centered, top: target.bottom + gap },
    { left: centered, top: target.top - gap - card.height },
  ];
  const fitting = options.find(
    ({ left, top }) =>
      left >= area.left &&
      top >= area.top &&
      left + card.width <= area.right &&
      top + card.height <= area.bottom,
  );
  return (
    fitting ?? { left: clamp(target.right + gap, area.left, area.right - card.width), top: level }
  );
}

/**
 * A small card next to something on the board. It follows the board and stays clear of
 * the controls around it. Without a target, it opens below the controls at the top right.
 */
export function Floating({
  api,
  target,
  pin = false,
  badge,
  title,
  hint,
  className = "",
  onClose,
  onEscape = onClose,
  children,
}: {
  api: ExcalidrawImperativeAPI;
  target: Bounds | undefined;
  /** The target is a point with a pin on it. */
  pin?: boolean;
  badge?: ReactNode;
  title: ReactNode;
  hint?: ReactNode;
  className?: string;
  onClose: () => void;
  /** Escape closes the card, unless something inside has to close first. */
  onEscape?: () => void;
  children: ReactNode;
}) {
  const { toScreen, zoom } = useScene(api);
  const card = useRef<HTMLElement>(null);
  const titleId = useId();
  useEscape(true, onEscape);
  const [, resized] = useReducer((count: number) => count + 1, 0);
  const [position, setPosition] = useState({ left: 0, top: 0 });

  useEffect(() => {
    const element = card.current;
    if (!element?.parentElement) return;
    // With the focus on the canvas, the Delete key would delete the selected elements.
    if (!element.contains(document.activeElement)) element.focus({ preventScroll: true });
    const observer = new ResizeObserver(resized);
    observer.observe(element);
    observer.observe(element.parentElement);
    // An on-screen keyboard makes only the visual viewport smaller.
    visualViewport?.addEventListener("resize", resized);
    return () => {
      observer.disconnect();
      visualViewport?.removeEventListener("resize", resized);
    };
  }, []);

  useLayoutEffect(() => {
    const element = card.current;
    const stage = element?.parentElement;
    if (!element || !stage) return;
    const style = getComputedStyle(stage);
    const inset = (name: string) => Number.parseFloat(style.getPropertyValue(name)) || 12;
    const height = Math.min(stage.clientHeight, visualViewport?.height ?? stage.clientHeight);
    const area = {
      left: 12,
      top: inset("--chrome-top"),
      right: stage.clientWidth - 12,
      bottom: height - inset("--chrome-bottom"),
    };
    const size = { width: element.offsetWidth, height: element.offsetHeight };
    const start = target && toScreen(target);
    const next = start
      ? placeBeside(
          {
            left: start.x,
            top: start.y - (pin ? PIN_SIZE : 0),
            right: start.x + (pin ? PIN_SIZE : target.width * zoom),
            bottom: start.y + target.height * zoom,
          },
          size,
          area,
        )
      : { left: area.right - size.width - 4, top: area.top };
    if (next.left !== position.left || next.top !== position.top) setPosition(next);
  });

  return (
    <section
      ref={card}
      className={`surface floating ${className}`}
      aria-labelledby={titleId}
      tabIndex={-1}
      style={{ transform: `translate(${position.left}px, ${position.top}px)` }}
    >
      <header className="floating-header">
        {badge}
        <h2 id={titleId}>{title}</h2>
        {hint && <span className="hint">{hint}</span>}
        <IconButton icon="close" label="Close" onClick={onClose} />
      </header>
      {children}
    </section>
  );
}

/** Returns shortcuts to the canvas after a card that had the focus closes. */
export function focusCanvas() {
  document.querySelector<HTMLElement>(".excalidraw")?.focus({ preventScroll: true });
}
