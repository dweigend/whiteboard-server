import type {
  AgentSession,
  BoardAgentEvent,
  BoardMetadata,
  FeedbackTarget,
  Project,
} from "@whiteboard/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { listAgents, listBoards, listProjects, listTargets } from "./api";

export type Workspace = {
  projects: Project[];
  /** Every board, including archived ones. */
  boards: BoardMetadata[];
  /** Boards that match the search and the archive filter. */
  visible: BoardMetadata[];
  targets: FeedbackTarget[];
  /** The most recently updated one comes first. */
  agents: AgentSession[];
};

/** Applies a live event. It says nothing about agents that work on other boards. */
export function withAgent<T extends Pick<Workspace, "boards" | "visible" | "agents">>(
  workspace: T,
  { boardId, agentId, agent }: BoardAgentEvent,
): T {
  const assign = (boards: BoardMetadata[]) =>
    boards.map((board) => (board.id === boardId ? { ...board, agentId } : board));
  const known = workspace.agents.find(({ id }) => id === agent?.id);
  const agents =
    !agent || (known && known.updatedAt > agent.updatedAt)
      ? workspace.agents
      : [agent, ...workspace.agents.filter((entry) => entry !== known)].sort(
          (a, b) => b.updatedAt - a.updatedAt,
        );
  return {
    ...workspace,
    boards: assign(workspace.boards),
    visible: assign(workspace.visible),
    agents,
  };
}

export function useWorkspace(report: (error: unknown) => string) {
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const [data, setData] = useState<Workspace>();
  const [error, setError] = useState("");
  const turn = useRef(0);
  /** Events during a load are applied to its result, which may be older. */
  const events = useRef<BoardAgentEvent[] | undefined>(undefined);
  const search = query.trim();

  const refresh = useCallback(async () => {
    const current = ++turn.current;
    const missed: BoardAgentEvent[] = [];
    events.current = missed;
    try {
      const [projects, boards, visible, targets, agents] = await Promise.all([
        listProjects(),
        listBoards(true),
        listBoards(archived, search),
        listTargets(),
        listAgents(),
      ]);
      if (current !== turn.current) return;
      setData(missed.reduce(withAgent, { projects, boards, visible, targets, agents }));
      setError("");
    } catch (failure) {
      if (current === turn.current) setError(report(failure));
    } finally {
      if (current === turn.current) events.current = undefined;
    }
  }, [archived, search, report]);

  const receive = useCallback((event: BoardAgentEvent) => {
    events.current?.push(event);
    setData((latest) => latest && withAgent(latest, event));
  }, []);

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

  return { data, error, refresh, receive, query, setQuery, archived, setArchived };
}
