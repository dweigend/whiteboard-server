import type { BoardMetadata, FeedbackTarget, Project } from "@whiteboard/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { listBoards, listProjects, listTargets } from "./api";

export type Workspace = {
  projects: Project[];
  /** Every board, including archived ones. */
  boards: BoardMetadata[];
  /** Boards that match the search and the archive filter. */
  visible: BoardMetadata[];
  targets: FeedbackTarget[];
};

export function useWorkspace(report: (error: unknown) => string) {
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const [data, setData] = useState<Workspace>();
  const [error, setError] = useState("");
  const turn = useRef(0);
  const search = query.trim();

  const refresh = useCallback(async () => {
    const current = ++turn.current;
    try {
      const [projects, boards, visible, targets] = await Promise.all([
        listProjects(),
        listBoards(true),
        listBoards(archived, search),
        listTargets(),
      ]);
      if (current !== turn.current) return;
      setData({ projects, boards, visible, targets });
      setError("");
    } catch (failure) {
      if (current === turn.current) setError(report(failure));
    }
  }, [archived, search, report]);

  useEffect(() => {
    const timer = setTimeout(refresh, search ? 150 : 0);
    // Agents and other tabs also change projects and boards.
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh, search]);

  return { data, error, refresh, query, setQuery, archived, setArchived };
}
