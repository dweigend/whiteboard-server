import {
  type McpRequestId,
  mcpCall,
  mcpError,
  mcpInitialize,
  mcpProtocolHeader,
  mcpRequest,
  mcpResponse,
  mcpTools,
} from "@whiteboard/shared/mcp";
import { type ZodType, z } from "zod";
import { createSchema } from "zod-openapi";
import { BoardConflict, HttpError } from "./errors";
import { InvalidJsonError, withJson } from "./http-body";

type ToolName = keyof typeof mcpTools;
type ToolHandlers = {
  [K in ToolName]: (
    args: z.output<(typeof mcpTools)[K]["input"]>,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
};

const versions = ["2025-11-25", "2025-06-18"] as const;
const tools = Object.entries(mcpTools).map(([name, { input, ...descriptor }]) => ({
  name,
  ...descriptor,
  inputSchema: createSchema(input, { schemaType: "input" }).schema,
}));

function bind<S extends ZodType>(input: S, handle: (args: z.output<S>) => unknown) {
  return (args: unknown) => handle(input.parse(args));
}

function success(id: McpRequestId, result: unknown) {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function failure(id: McpRequestId | null, code: number, message: string, status = 200) {
  return Response.json(mcpError(id, code, message), { status });
}

function content(value: unknown) {
  return [{ type: "text", text: JSON.stringify(value) }];
}

function toolFailure(error: unknown) {
  if (error instanceof BoardConflict) {
    return {
      isError: true,
      content: content({
        status: error.status,
        error: error.message,
        currentRevision: error.currentRevision,
        conflicts: error.conflicts.slice(0, 50),
        conflictCount: error.conflicts.length,
        hint: "Use get_board_elements to refresh the current elements.",
      }),
    };
  }
  if (error instanceof HttpError) {
    return {
      isError: true,
      content: content({ status: error.status, error: error.message, ...error.details }),
    };
  }
  if (error instanceof z.ZodError) {
    return {
      isError: true,
      content: content({ status: 400, error: "Invalid tool arguments", issues: error.issues }),
    };
  }
  throw error;
}

function acceptsJson(accept: string | null) {
  if (accept === null) return true;
  const types = accept
    .toLowerCase()
    .split(",")
    .map((entry) => entry.trim().split(/\s*;\s*/));
  for (const media of ["application/json", "application/*", "*/*"]) {
    const matches = types.filter(([type]) => type === media);
    if (matches.length > 0) {
      return matches.some(
        ([, ...params]) => Number(params.find((p) => p.startsWith("q="))?.slice(2) ?? 1) > 0,
      );
    }
  }
  return false;
}

export function createMcpHandler(handlers: ToolHandlers, reserve: (bytes: number) => () => void) {
  function bindTool<K extends ToolName>(name: K) {
    return bind(mcpTools[name].input, handlers[name]);
  }
  const calls = new Map(
    (Object.keys(handlers) as ToolName[]).map((name) => [name, bindTool(name)]),
  );
  // All callers share the server's command queue and authenticated board store.
  const callsPerSecond = 120;
  let allowance = callsPerSecond;
  let lastCall = performance.now();

  function limitToolCalls() {
    const now = performance.now();
    allowance = Math.min(callsPerSecond, allowance + ((now - lastCall) * callsPerSecond) / 1000);
    lastCall = now;
    if (allowance < 1) throw new HttpError(429, "MCP tool call rate exceeded");
    allowance--;
  }

  async function handle(
    raw: unknown,
    accept: string | null,
    authorizeTool?: (name: string) => void,
  ) {
    if (mcpResponse.safeParse(raw).success) return new Response(null, { status: 202 });

    const parsed = mcpRequest.safeParse(raw);
    if (!parsed.success) return failure(null, -32600, "Invalid Request", 400);

    const { id, method, params } = parsed.data;
    if (id === undefined) {
      if (method === "initialize") return failure(null, -32600, "Initialize requires an ID", 400);
      // Client notifications, including notifications/initialized, have no response.
      return new Response(null, { status: 202 });
    }
    if (!acceptsJson(accept)) return failure(id, -32600, "Accept must allow application/json", 406);

    try {
      switch (method) {
        case "initialize": {
          const input = mcpInitialize.safeParse(params);
          if (!input.success) return failure(id, -32602, "Invalid initialize parameters");
          const protocolVersion =
            versions.find((version) => version === input.data.protocolVersion) ?? versions[0];
          return success(id, {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "whiteboard-server", version: "0.1.0" },
          });
        }
        case "ping":
          return success(id, {});
        case "tools/list":
          return success(id, { tools });
        case "tools/call": {
          const input = mcpCall.safeParse(params);
          if (!input.success) return failure(id, -32602, "Invalid tools/call parameters");
          const call = calls.get(input.data.name as ToolName);
          if (!call) return failure(id, -32602, "Unknown tool");
          try {
            authorizeTool?.(input.data.name);
            limitToolCalls();
            const result = await call(input.data.arguments);
            return success(id, { content: content(result), structuredContent: result });
          } catch (error) {
            return success(id, toolFailure(error));
          }
        }
        default:
          return failure(id, -32601, "Method not found");
      }
    } catch (error) {
      console.error(error);
      return failure(id, -32603, "Internal error");
    }
  }

  return async (request: Request, authorizeTool?: (name: string) => void) => {
    const version = request.headers.get(mcpProtocolHeader);
    if (version !== null && !versions.some((supported) => supported === version)) {
      return failure(null, -32600, "Unsupported MCP protocol version", 400);
    }
    if (request.method !== "POST") {
      // This stateless transport uses JSON responses. GET may decline the optional SSE stream.
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    try {
      return await withJson(
        request,
        (raw) => handle(raw, request.headers.get("accept"), authorizeTool),
        reserve,
      );
    } catch (error) {
      if (error instanceof InvalidJsonError) return failure(null, -32700, error.message, 400);
      throw error;
    }
  };
}
