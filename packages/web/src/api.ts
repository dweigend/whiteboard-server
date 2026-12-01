import {
  type CommentAnchor,
  type FeedbackDelivery,
  assetMetadata,
  boardComment,
  boardMetadata,
  feedbackDelivery,
  feedbackTarget,
  project,
  sha256,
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
export const updateBoard = async (id: string, input: BoardInput) =>
  read(boardMetadata, await request(boardApi(id), send("PATCH", input)));
export const deleteBoard = (id: string) => request(boardApi(id), send("DELETE"));

const comments = (board: string) => `${boardApi(board)}/comments`;
export const listComments = async (board: string) =>
  read(boardComment.array(), await request(comments(board)));
export const createComment = async (
  board: string,
  input: { author?: string; body: string } & ({ anchor: NewAnchor } | { threadId: string }),
) => read(boardComment, await request(comments(board), post(input)));
export const resolveThread = async (board: string, id: string, resolved: boolean) =>
  read(boardComment, await request(`${comments(board)}/${id}`, send("PATCH", { resolved })));
export const deleteComment = (board: string, id: string) =>
  request(`${comments(board)}/${id}`, send("DELETE"));

const feedback = (board: string) => `${boardApi(board)}/feedback`;
export const listTargets = async () =>
  read(feedbackTarget.array(), await request("/api/feedback-targets"));
export const listDeliveries = async (board: string) =>
  read(feedbackDelivery.array(), await request(feedback(board)));

// A failed delivery is still a stored receipt, sent with status 502.
async function receipt(url: string, init: RequestInit): Promise<FeedbackDelivery> {
  const response = await fetch(url, init).catch(() => {
    throw new RequestError(0, "The server can't be reached. Check your connection.");
  });
  const body: unknown = await response.json().catch(() => undefined);
  const parsed = feedbackDelivery.safeParse(body);
  if (parsed.success) return parsed.data;
  const message = (body as { error?: unknown } | undefined)?.error;
  throw new RequestError(
    response.status,
    typeof message === "string" ? message : "The server sent an unexpected response.",
  );
}

type FeedbackInput = {
  targetId: string;
  note: string;
  selectedIds: string[];
  expectedRevision: number;
  screenshotScope: "board" | "selection" | "none";
  /** Repeating a key returns the receipt of the first request and sends nothing. */
  idempotencyKey?: string;
  /** A PNG that was uploaded before. Leave it out when sending a screenshot. */
  pngSha256?: string;
  /** Only for the "selection" scope: the server adds them to the bounds of the selection. */
  pixelWidth?: number;
  pixelHeight?: number;
  padding?: number;
};
export function sendFeedback(board: string, payload: FeedbackInput, screenshot?: Blob) {
  if (!screenshot) return receipt(feedback(board), post(payload));
  const body = new FormData();
  body.set("payload", JSON.stringify(payload));
  body.set("screenshot", screenshot, "screenshot.png");
  return receipt(feedback(board), { method: "POST", body });
}
export const retryFeedback = (board: string, delivery: string) =>
  receipt(`${feedback(board)}/${delivery}/retry`, post({}));

export const uploadScreenshot = async (body: Blob) =>
  read(assetMetadata, await request("/api/assets", { method: "POST", body }));

export async function uploadAsset(body: Blob) {
  const response = await request("/api/assets", { method: "POST", body });
  const result = (await response.json()) as { sha256?: unknown };
  const parsed = sha256.safeParse(result?.sha256);
  if (!parsed.success) throw new Error("Invalid asset hash returned by server.");
  return parsed.data;
}
