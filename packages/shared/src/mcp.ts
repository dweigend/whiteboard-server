import { z } from "zod";
import {
  agentBatchInput,
  boardFilters,
  createBoard,
  createProject,
  elementFilters,
  hasValidCommentAnchor,
  id,
  nestedCommentInput,
  patchCommentInput,
  sha256,
  validateAgentBatch,
} from "./index";

const boardId = { boardId: id };
const commentId = { ...boardId, commentId: id };

function tool<S extends z.ZodType>(description: string, input: S) {
  return { description, input };
}

export const mcpTools = {
  list_projects: tool("List projects.", z.object({}).strict()),
  create_project: tool("Create a project.", createProject),
  list_boards: tool(
    "List boards, optionally filtered by project, archive status, or name.",
    boardFilters,
  ),
  create_board: tool("Create a board.", createBoard),
  get_board_summary: tool(
    "Get the board revision, bounds, counts, frames, and text.",
    z.object(boardId).strict(),
  ),
  get_board_elements: tool(
    "Get a page of live elements, optionally filtered by IDs, type, frame, or origin.",
    elementFilters.extend(boardId),
  ),
  apply_board_operations: tool(
    "Apply an idempotent batch. Supply baseRevision or expectedVersion on every operation (0 for new IDs). Without baseRevision, updating a container’s text also requires expectedTextVersion for its bound label. Image operations use the uploaded asset SHA-256 as fileId.",
    agentBatchInput.extend(boardId).superRefine(validateAgentBatch),
  ),
  list_comments: tool(
    "List board comments, optionally filtered by resolution.",
    z.object({ ...boardId, resolved: z.boolean().optional() }).strict(),
  ),
  add_comment: tool(
    "Create a comment or reply to a thread.",
    nestedCommentInput
      .extend(boardId)
      .refine(hasValidCommentAnchor, "Replies inherit the thread anchor"),
  ),
  update_comment: tool(
    "Edit a comment body or resolve or reopen its thread.",
    patchCommentInput
      .extend(commentId)
      .refine(
        ({ body, resolved }) => body !== undefined || resolved !== undefined,
        "Provide a change",
      ),
  ),
  delete_comment: tool("Delete a board comment.", z.object(commentId).strict()),
  list_feedback_deliveries: tool(
    "List recent feedback deliveries with their saved selection, board revision, and screenshot hash.",
    z.object(boardId).strict(),
  ),
  get_asset_info: tool(
    "Check asset availability by SHA-256 and get its metadata. Download bytes separately via the assets API.",
    z.object({ sha256 }).strict(),
  ),
};

export const mcpAccept = "application/json, text/event-stream";
export const mcpProtocolHeader = "MCP-Protocol-Version";
const rpcParams = z.record(z.unknown());
export const mcpRequestId = z.union([z.string(), z.number().int()]);
export type McpRequestId = z.infer<typeof mcpRequestId>;
export const mcpRequest = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: mcpRequestId.optional(),
    method: z.string().min(1),
    params: rpcParams.optional(),
  })
  .strict();
const rpcErrorData = z
  .object({ code: z.number().int(), message: z.string(), data: z.unknown().optional() })
  .strict();
export const mcpResponse = z.union([
  z.object({ jsonrpc: z.literal("2.0"), id: mcpRequestId, result: rpcParams }).strict(),
  z
    .object({ jsonrpc: z.literal("2.0"), id: mcpRequestId.nullable(), error: rpcErrorData })
    .strict(),
]);
export const mcpInitialize = z.object({
  protocolVersion: z.string(),
  capabilities: rpcParams,
  clientInfo: z.object({ name: z.string(), version: z.string() }),
});
export const mcpCall = z.object({ name: z.string(), arguments: rpcParams.default({}) });

export function mcpError(id: McpRequestId | null, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0" as const, id, error: { code, message, data } };
}
