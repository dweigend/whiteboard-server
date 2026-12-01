import { createInterface } from "node:readline";
import type { WhiteboardClient } from "@whiteboard/shared/client";
import { mcpError, mcpRequest, mcpResponse } from "@whiteboard/shared/mcp";

function json(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function write(value: unknown) {
  return new Promise<void>((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(value)}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export async function bridgeStdio(client: WhiteboardClient) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  let version: string | undefined;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const request = mcpRequest.safeParse(json(line)).data;
      let reply: unknown;
      try {
        const response = await client.postMcp(line, version);
        if (response.status === 202) {
          if (request?.id !== undefined) throw new Error("Missing JSON-RPC reply from /mcp");
          continue;
        }
        reply = await response.json().catch(() => undefined);
        const parsed = mcpResponse.safeParse(reply);
        if (!parsed.success) {
          const message =
            reply &&
            typeof reply === "object" &&
            "error" in reply &&
            typeof reply.error === "string"
              ? `: ${reply.error}`
              : "";
          throw new Error(`HTTP ${response.status} from /mcp${message}`);
        }
        if (request?.method === "initialize" && "result" in parsed.data) {
          const negotiated = parsed.data.result.protocolVersion;
          if (typeof negotiated === "string") version = negotiated;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`whiteboard mcp: ${message}\n`);
        if (request && request.id === undefined) continue;
        reply = mcpError(request?.id ?? null, -32000, message);
      }
      await write(reply);
    }
  } finally {
    lines.close();
  }
}
