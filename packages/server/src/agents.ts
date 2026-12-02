import type { Database } from "bun:sqlite";
import type { AgentSession, FeedbackTargetConfig, upsertAgent } from "@whiteboard/shared";
import type { z } from "zod";
import type { Boards } from "./boards";
import { HttpError } from "./errors";

const fields = `id, name, group_name AS "group", kind, link, ref, target_id AS targetId,
  created_at AS createdAt, updated_at AS updatedAt`;
const agentLimit = 200;
const retentionMs = 30 * 24 * 60 * 60 * 1000;

type AgentInput = z.output<typeof upsertAgent>;

export class Agents {
  private readonly targetIds: Set<string>;

  constructor(
    private readonly db: Database,
    private readonly boards: Boards,
    targets: FeedbackTargetConfig[],
  ) {
    this.targetIds = new Set(targets.map(({ id }) => id));
  }

  list() {
    return this.db
      .query<AgentSession, []>(`SELECT ${fields} FROM agents ORDER BY updated_at DESC, rowid DESC`)
      .all();
  }

  get(agentId: string) {
    return this.db
      .query<AgentSession, [string]>(`SELECT ${fields} FROM agents WHERE id = ?`)
      .get(agentId);
  }

  private boundBoards(agentId: string) {
    return this.db
      .query<{ id: string }, [string]>("SELECT id FROM boards WHERE agent_id = ?")
      .all(agentId)
      .map(({ id }) => id);
  }

  private save(agentId: string, input: AgentInput, now: number) {
    const { name, group = null, kind = null, link = null, ref = null, targetId = null } = input;
    if (targetId !== null && !this.targetIds.has(targetId)) {
      throw new HttpError(400, "A configured feedback target is required");
    }
    this.db.run(
      `DELETE FROM agents WHERE id != ? AND updated_at < ?
      AND NOT EXISTS (SELECT 1 FROM boards WHERE agent_id = agents.id)`,
      [agentId, now - retentionMs],
    );
    const count = this.db
      .query<{ total: number }, []>("SELECT count(*) AS total FROM agents")
      .get()?.total;
    if ((count ?? 0) >= agentLimit && !this.get(agentId)) {
      throw new HttpError(409, "Agent registry is full");
    }
    const agent = this.db
      .query<AgentSession, [string, string, ...Array<string | number | null>]>(`
        INSERT INTO agents (id, name, group_name, kind, link, ref, target_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, group_name = excluded.group_name,
          kind = excluded.kind, link = excluded.link, ref = excluded.ref,
          target_id = excluded.target_id, updated_at = excluded.updated_at
        RETURNING ${fields}
      `)
      .get(agentId, name, group, kind, link, ref, targetId, now, now);
    if (!agent) throw new Error("Agent write did not return a row");
    return agent;
  }

  upsert(agentId: string, input: AgentInput) {
    return this.db.transaction(() => {
      const agent = this.save(agentId, input, Date.now());
      return { agent, affectedBoardIds: this.boundBoards(agentId) };
    })();
  }

  delete(agentId: string, options?: { unboundOnly?: boolean }) {
    return this.db.transaction(() => {
      const affectedBoardIds = this.boundBoards(agentId);
      if (options?.unboundOnly && affectedBoardIds.length) {
        throw new HttpError(409, "Agent is bound to a board");
      }
      if (!this.db.run("DELETE FROM agents WHERE id = ?", [agentId]).changes) {
        throw new HttpError(404, "Agent not found");
      }
      return { affectedBoardIds };
    })();
  }

  attach(boardId: string, agentId: string, input?: AgentInput) {
    return this.db.transaction(() => {
      this.boards.getBoard(boardId);
      const now = Date.now();
      const agent = input ? this.save(agentId, input, now) : this.get(agentId);
      if (!agent) throw new HttpError(404, "Agent not found");
      this.db.run("UPDATE boards SET agent_id = ?, updated_at = ? WHERE id = ?", [
        agentId,
        now,
        boardId,
      ]);
      const affectedBoardIds = input ? this.boundBoards(agentId) : [boardId];
      return { board: this.boards.getBoard(boardId), agent, affectedBoardIds };
    })();
  }

  detach(boardId: string, expectedAgentId?: string) {
    return this.db.transaction(() => {
      const board = this.boards.getBoard(boardId);
      if (expectedAgentId !== undefined && board.agentId !== expectedAgentId) {
        throw new HttpError(409, "Board agent has changed", { currentAgentId: board.agentId });
      }
      if (board.agentId === null) return { board, changed: false };
      this.db.run("UPDATE boards SET agent_id = NULL, updated_at = ? WHERE id = ?", [
        Date.now(),
        boardId,
      ]);
      return { board: this.boards.getBoard(boardId), changed: true };
    })();
  }
}
