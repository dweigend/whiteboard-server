import { z } from "zod";
import {
  ack,
  agentBatch,
  agentBatchResult,
  agentSession,
  assetMetadata,
  attachAgentInput,
  attachAgentResult,
  boardComment,
  boardElementsPage,
  boardFilters,
  boardMetadata,
  boardSummary,
  commentFilters,
  createBoard,
  createComment,
  createLibraryItem,
  createProject,
  detachAgentOptions,
  discardOriginOptions,
  discardOriginResult,
  elementFilters,
  feedbackDelivery,
  httpUrl,
  id,
  importMermaidRequest,
  importMermaidResult,
  libraryFilters,
  libraryItem,
  libraryListResponse,
  origin,
  patchBoard,
  patchComment,
  patchLibraryItem,
  patchProject,
  project,
  restoreBatch,
  scene,
  sha256,
  snapshotMetadata,
  upsertAgent,
} from "./index";
import { mcpAccept, mcpProtocolHeader } from "./mcp";

const connection = z.object({
  url: httpUrl
    .refine((value) => {
      const url = new URL(value);
      return !url.search && !url.hash;
    }, "Server URL cannot include a query or fragment")
    .default("http://127.0.0.1:3000"),
  token: z.string().min(1).max(4096).optional(),
  timeoutMs: z.number().int().min(1).max(2_147_483_647).default(30_000),
});

export class WhiteboardHttpError extends Error {
  constructor(
    readonly status: number,
    readonly details: unknown,
  ) {
    const message = z.object({ error: z.string() }).safeParse(details).data?.error;
    super(message ? `HTTP ${status}: ${message}` : `HTTP ${status}`);
    this.name = "WhiteboardHttpError";
  }
}

function query(filters: Record<string, string | number | boolean | string[] | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.size ? `?${params}` : "";
}

export class WhiteboardClient {
  private readonly base: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;

  constructor(options: z.input<typeof connection> = {}) {
    const { url, token, timeoutMs } = connection.parse(options);
    this.base = url.replace(/\/+$/, "");
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  private send(path: string, method: string, headers: Headers, body?: string | Uint8Array) {
    if (this.token) headers.set("Authorization", `Bearer ${this.token}`);
    return fetch(this.base + path, {
      method,
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  private async request(path: string, method: string, body?: string | Uint8Array) {
    const headers = new Headers();
    if (body !== undefined) {
      headers.set(
        "Content-Type",
        typeof body === "string" ? "application/json" : "application/octet-stream",
      );
    }
    const response = await this.send(path, method, headers, body);
    if (!response.ok) {
      const details: unknown = await response.json().catch(() => undefined);
      throw new WhiteboardHttpError(response.status, details);
    }
    return response;
  }

  private async json<S extends z.ZodType>(
    path: string,
    schema: S,
    method = "GET",
    data?: unknown,
  ): Promise<z.output<S>> {
    const response = await this.request(
      path,
      method,
      data === undefined ? undefined : JSON.stringify(data),
    );
    return schema.parse(await response.json());
  }

  listProjects() {
    return this.json("/api/projects", project.array());
  }

  createProject(input: z.input<typeof createProject>) {
    return this.json("/api/projects", project, "POST", createProject.parse(input));
  }

  updateProject(projectId: string, input: z.input<typeof patchProject>) {
    return this.json(
      `/api/projects/${id.parse(projectId)}`,
      project,
      "PATCH",
      patchProject.parse(input),
    );
  }

  async deleteProject(projectId: string, force?: boolean) {
    await this.request(`/api/projects/${id.parse(projectId)}${query({ force })}`, "DELETE");
  }

  listLibrary(filters: z.input<typeof libraryFilters> = {}) {
    return this.json(`/api/library${query(libraryFilters.parse(filters))}`, libraryListResponse);
  }

  createLibraryItem(input: z.input<typeof createLibraryItem>) {
    return this.json("/api/library", libraryItem, "POST", createLibraryItem.parse(input));
  }

  patchLibraryItem(itemId: string, input: z.input<typeof patchLibraryItem>) {
    return this.json(
      `/api/library/${id.parse(itemId)}`,
      libraryItem,
      "PATCH",
      patchLibraryItem.parse(input),
    );
  }

  async deleteLibraryItem(itemId: string) {
    await this.request(`/api/library/${id.parse(itemId)}`, "DELETE");
  }

  listAgents() {
    return this.json("/api/agents", agentSession.array());
  }

  upsertAgent(agentId: string, input: z.input<typeof upsertAgent>) {
    return this.json(
      `/api/agents/${id.parse(agentId)}`,
      agentSession,
      "PUT",
      upsertAgent.parse(input),
    );
  }

  async deleteAgent(agentId: string, options: { unboundOnly?: boolean } = {}) {
    await this.request(`/api/agents/${id.parse(agentId)}${query(options)}`, "DELETE");
  }

  attachAgent(boardId: string, agentId: string, input: z.input<typeof upsertAgent>) {
    return this.json(
      `/api/boards/${id.parse(boardId)}/agent`,
      attachAgentResult,
      "PUT",
      attachAgentInput.parse({ ...input, id: agentId }),
    );
  }

  detachAgent(boardId: string, expectedAgentId?: string) {
    const options = detachAgentOptions.parse({ expectedAgentId });
    return this.json(
      `/api/boards/${id.parse(boardId)}/agent${query(options)}`,
      boardMetadata,
      "DELETE",
    );
  }

  listBoards(filters: z.input<typeof boardFilters> = {}) {
    return this.json(`/api/boards${query(boardFilters.parse(filters))}`, boardMetadata.array());
  }

  createBoard(input: z.input<typeof createBoard>) {
    return this.json("/api/boards", boardMetadata, "POST", createBoard.parse(input));
  }

  getBoard(boardId: string) {
    return this.json(`/api/boards/${id.parse(boardId)}`, scene);
  }

  updateBoard(boardId: string, input: z.input<typeof patchBoard>) {
    return this.json(
      `/api/boards/${id.parse(boardId)}`,
      boardMetadata,
      "PATCH",
      patchBoard.parse(input),
    );
  }

  async deleteBoard(boardId: string) {
    await this.request(`/api/boards/${id.parse(boardId)}`, "DELETE");
  }

  getBoardSummary(boardId: string) {
    return this.json(`/api/boards/${id.parse(boardId)}/summary`, boardSummary);
  }

  getBoardElements(boardId: string, filters: z.input<typeof elementFilters> = {}) {
    return this.json(
      `/api/boards/${id.parse(boardId)}/elements${query(elementFilters.parse(filters))}`,
      boardElementsPage,
    );
  }

  applyBoardOperations(boardId: string, input: z.input<typeof agentBatch>) {
    return this.json(
      `/api/boards/${id.parse(boardId)}/batches`,
      agentBatchResult,
      "POST",
      agentBatch.parse(input),
    );
  }

  importMermaid(boardId: string, payload: z.input<typeof importMermaidRequest>) {
    return this.json(
      `/api/boards/${id.parse(boardId)}/mermaid`,
      importMermaidResult,
      "POST",
      importMermaidRequest.parse(payload),
    );
  }

  listSnapshots(boardId: string) {
    return this.json(`/api/boards/${id.parse(boardId)}/snapshots`, snapshotMetadata.array());
  }

  restoreSnapshot(boardId: string, snapshotId: string, input: z.input<typeof restoreBatch>) {
    return this.json(
      `/api/boards/${id.parse(boardId)}/snapshots/${id.parse(snapshotId)}/restore`,
      ack,
      "POST",
      restoreBatch.parse(input),
    );
  }

  discardOrigin(boardId: string, value: string, options?: z.input<typeof discardOriginOptions>) {
    return this.json(
      `/api/boards/${id.parse(boardId)}/origins/${origin.parse(value)}${query(discardOriginOptions.parse(options ?? {}))}`,
      discardOriginResult,
      "DELETE",
    );
  }

  listComments(boardId: string, filters?: boolean | z.input<typeof commentFilters>) {
    const input = commentFilters.parse(
      typeof filters === "boolean" ? { resolved: filters } : (filters ?? {}),
    );
    return this.json(
      `/api/boards/${id.parse(boardId)}/comments${query(input)}`,
      boardComment.array(),
    );
  }

  addComment(boardId: string, input: z.input<typeof createComment>) {
    return this.json(
      `/api/boards/${id.parse(boardId)}/comments`,
      boardComment,
      "POST",
      createComment.parse(input),
    );
  }

  updateComment(boardId: string, commentId: string, input: z.input<typeof patchComment>) {
    return this.json(
      `/api/boards/${id.parse(boardId)}/comments/${id.parse(commentId)}`,
      boardComment,
      "PATCH",
      patchComment.parse(input),
    );
  }

  async deleteComment(boardId: string, commentId: string) {
    await this.request(
      `/api/boards/${id.parse(boardId)}/comments/${id.parse(commentId)}`,
      "DELETE",
    );
  }

  async uploadAsset(bytes: Uint8Array) {
    const response = await this.request("/api/assets", "POST", bytes);
    return assetMetadata.parse(await response.json());
  }

  async downloadAsset(hash: string) {
    const response = await this.request(`/api/assets/${sha256.parse(hash)}`, "GET");
    return new Uint8Array(await response.arrayBuffer());
  }

  listFeedbackDeliveries(boardId: string) {
    return this.json(`/api/boards/${id.parse(boardId)}/feedback`, feedbackDelivery.array());
  }

  postMcp(line: string, protocolVersion?: string) {
    const headers = new Headers({ Accept: mcpAccept, "Content-Type": "application/json" });
    if (protocolVersion !== undefined) headers.set(mcpProtocolHeader, protocolVersion);
    return this.send("/mcp", "POST", headers, line);
  }
}
