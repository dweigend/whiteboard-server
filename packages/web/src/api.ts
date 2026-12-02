import {
  type CommentAnchor,
  type FeedbackDelivery,
  agentSession,
  boardComment,
  boardMetadata,
  discardOriginResult,
  feedbackDelivery,
  feedbackTarget,
  libraryItem,
  libraryListResponse,
  project,
  serverCapabilities,
  sha256,
  transcriptionResponse,
} from "@whiteboard/shared";
import { RequestError, post, request } from "./sync";

type Schema<T> = { safeParse(value: unknown): { success: boolean; data?: T } };

async function read<T>(schema: Schema<T>, response: Response): Promise<T> {
  const parsed = schema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) throw new Error("The server sent an unexpected response.");
  return parsed.data as T;
}

function send(method: "PATCH" | "DELETE", body?: unknown): RequestInit {
  return body === undefined ? { method } : { ...post(body), method };
}

export const boardApi = (id: string) => `/api/boards/${id}`;

export type ProjectInput = { name?: string; parentId?: string | null; description?: string };
export type BoardInput = {
  name?: string;
  projectId?: string;
  description?: string;
  feedbackTargetId?: string | null;
  archived?: boolean;
};
export type NewAnchor =
  | Exclude<CommentAnchor, { type: "element" }>
  | { type: "element"; elementId: string };

export const listProjects = async () => read(project.array(), await request("/api/projects"));
export const createProject = async (input: ProjectInput) =>
  read(project, await request("/api/projects", post(input)));
export const updateProject = async (id: string, input: ProjectInput) =>
  read(project, await request(`/api/projects/${id}`, send("PATCH", input)));
export const deleteProject = (id: string, force: boolean) =>
  request(`/api/projects/${id}${force ? "?force=true" : ""}`, send("DELETE"));

export async function listBoards(includeArchived: boolean, query = "") {
  const params = new URLSearchParams({ includeArchived: String(includeArchived) });
  if (query) params.set("q", query);
  return read(boardMetadata.array(), await request(`/api/boards?${params}`));
}
export const createBoard = async (input: BoardInput) =>
  read(boardMetadata, await request("/api/boards", post(input)));
export const updateBoard = async (id: string, input: BoardInput & { agentId?: string | null }) =>
  read(boardMetadata, await request(boardApi(id), send("PATCH", input)));
export const deleteBoard = (id: string) => request(boardApi(id), send("DELETE"));

/** The most recently updated session comes first. */
export const listAgents = async () => read(agentSession.array(), await request("/api/agents"));

const comments = (board: string) => `${boardApi(board)}/comments`;
export const listComments = async (board: string) =>
  read(boardComment.array(), await request(comments(board)));
export type CommentInput = {
  author: string;
  body: string;
  kind?: "ai_task" | "note";
  snapshotSha256?: string;
  /** Repeating a key returns the comment of the first request and changes nothing. */
  idempotencyKey: string;
  // `reopen` puts the parent back to open, in the same transaction.
} & ({ anchor: NewAnchor } | { parentId: string; reopen?: boolean });
export const createComment = async (board: string, input: CommentInput) =>
  read(boardComment, await request(comments(board), post(input)));
/** Closes or reopens the comment and its whole thread. */
export const resolveThread = async (board: string, id: string, resolved: boolean) =>
  read(boardComment, await request(`${comments(board)}/${id}`, send("PATCH", { resolved })));
export const deleteComment = (board: string, id: string) =>
  request(`${comments(board)}/${id}`, send("DELETE"));

/** Deletes every element with this origin. Fails with status 409 if the board has changed. */
export const discardOrigin = async (board: string, origin: string, expectedRevision: number) =>
  read(
    discardOriginResult,
    await request(
      `${boardApi(board)}/origins/${origin}?expectedRevision=${expectedRevision}`,
      send("DELETE"),
    ),
  );

export type LibraryItem = ReturnType<typeof libraryItem.parse>;
export type NewLibraryItem = Pick<LibraryItem, "name" | "category" | "elements">;
export async function listLibrary(query: {
  q?: string;
  category?: string;
  limit: number;
  offset: number;
}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, String(value));
  return read(libraryListResponse, await request(`/api/library?${params}`));
}
export const createLibraryItem = async (input: NewLibraryItem) =>
  read(libraryItem, await request("/api/library", post(input)));
export const updateLibraryItem = async (id: string, input: { name: string; category: string }) =>
  read(libraryItem, await request(`/api/library/${id}`, send("PATCH", input)));
export const deleteLibraryItem = (id: string) => request(`/api/library/${id}`, send("DELETE"));

const feedback = (board: string) => `${boardApi(board)}/feedback`;
export const listTargets = async () =>
  read(feedbackTarget.array(), await request("/api/feedback-targets"));
export const listDeliveries = async (board: string) =>
  read(feedbackDelivery.array(), await request(feedback(board)));

/** The board has another agent than the message was meant for. Nothing was stored or sent. */
export class AgentChangedError extends RequestError {}

// A failed delivery is still a stored receipt, sent with status 502.
async function receipt(url: string, init: RequestInit): Promise<FeedbackDelivery> {
  const response = await fetch(url, init).catch(() => {
    throw new RequestError(0, "The server can't be reached. Check your connection.");
  });
  const body: unknown = await response.json().catch(() => undefined);
  const parsed = feedbackDelivery.safeParse(body);
  if (parsed.success) return parsed.data;
  const details = (body ?? {}) as { error?: unknown; currentAgentId?: unknown };
  // A changed revision has the same status, but it doesn't name an agent.
  const agentChanged = response.status === 409 && details.currentAgentId !== undefined;
  throw new (agentChanged ? AgentChangedError : RequestError)(
    response.status,
    typeof details.error === "string" ? details.error : "The server sent an unexpected response.",
  );
}

export type FeedbackInput = {
  targetId: string;
  note: string;
  selectedIds: string[];
  /** The server refuses the message with status 409 if the board has another revision. */
  expectedRevision?: number;
  /** The server also refuses it if the board has another agent. Null stands for no agent. */
  expectedAgentId?: string | null;
  screenshotScope: "board" | "selection" | "none";
  /** Repeating a key returns the receipt of the first request and sends nothing. */
  idempotencyKey?: string;
  pngSha256?: string;
  /** Only for the "selection" scope: the server adds them to the bounds of the selection. */
  pixelWidth?: number;
  pixelHeight?: number;
  padding?: number;
};
export const sendFeedback = (board: string, payload: FeedbackInput) =>
  receipt(feedback(board), post(payload));
export const retryFeedback = (
  board: string,
  delivery: string,
  input: Pick<FeedbackInput, "expectedAgentId"> = {},
) => receipt(`${feedback(board)}/${delivery}/retry`, post(input));

export const getCapabilities = async (signal?: AbortSignal) =>
  read(serverCapabilities, await request("/api/capabilities", { signal }));

export async function transcribeAudio(blob: Blob, language?: string, signal?: AbortSignal) {
  const body = new FormData();
  body.set("file", blob, "recording");
  if (language) body.set("language", language);
  return read(
    transcriptionResponse,
    await request("/api/transcribe", { method: "POST", body, signal }),
  );
}

export async function uploadAsset(body: Blob, signal?: AbortSignal) {
  const response = await request("/api/assets", { method: "POST", body, signal });
  const result = (await response.json()) as { sha256?: unknown };
  const parsed = sha256.safeParse(result?.sha256);
  if (!parsed.success) throw new Error("Invalid asset hash returned by server.");
  return parsed.data;
}
