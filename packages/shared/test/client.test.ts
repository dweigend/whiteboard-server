import { expect, test } from "bun:test";
import { WhiteboardClient } from "../src/client";

test("the configured request timeout covers the response body", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("["));
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    },
  });
  try {
    const client = new WhiteboardClient({ url: server.url.origin, timeoutMs: 200 });
    const response = await client.postMcp("{}");
    expect(response.status).toBe(200);
    await expect(response.json()).rejects.toThrow();
    await expect(client.listBoards()).rejects.toThrow();
  } finally {
    await server.stop(true);
  }
});
