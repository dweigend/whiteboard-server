import { useCallback, useEffect, useRef, useState } from "react";

const currentBoard = () =>
  /^\/boards\/([A-Za-z0-9_-]+)\/?$/.exec(location.pathname)?.[1] ?? "default";
const historyPosition = () => Number((history.state as { position?: unknown })?.position ?? 0);

export const boardPath = (id: string) => `/boards/${id}`;

/** Keeps the open board in the URL. `leave` runs first and can refuse the change. */
export function useBoardRoute(leave: () => Promise<boolean>) {
  const [boardId, setBoardId] = useState(currentBoard);
  const shown = useRef(boardId);
  const position = useRef(historyPosition());
  const busy = useRef(false);

  const change = useCallback(
    async (next?: string, force = false) => {
      if (busy.current) return false;
      busy.current = true;
      let allowed = force;
      try {
        allowed ||= await leave();
      } finally {
        busy.current = false;
      }
      if (!allowed) {
        // The browser has already moved after Back or Forward. Return to the open board.
        const moved = historyPosition() - position.current;
        if (moved) history.go(-moved);
        return false;
      }
      if (next !== undefined) {
        history.pushState({ position: historyPosition() + 1 }, "", boardPath(next));
      }
      position.current = historyPosition();
      shown.current = currentBoard();
      setBoardId(shown.current);
      return true;
    },
    [leave],
  );

  useEffect(() => {
    history.replaceState({ position: position.current }, "");
    const onPopState = () => {
      if (currentBoard() === shown.current) {
        if (!busy.current) position.current = historyPosition();
      } else {
        void change();
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [change]);

  return [boardId, change] as const;
}
