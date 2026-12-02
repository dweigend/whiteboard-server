import { join } from "node:path";
import {
  type AgentSession,
  BROADCAST_LIMIT,
  type BoardAgentEvent,
  type CommentEvent,
  type ImportMermaidRequest,
  LIBRARY_ITEM_LIMIT,
  type ServerCapabilities,
  WS_LIMIT,
  agentBatch,
  attachAgentInput,
  browserBatch,
  counter,
  createBoard,
  createComment,
  createLibraryItem,
  createProject,
  deleteAgentQuery,
  deleteProjectQuery,
  detachAgentOptions,
  type discardOriginOptions,
  discardOriginQuery,
  id,
  importMermaidRequest,
  listBoardElementsQuery,
  listBoardsQuery,
  listCommentsQuery,
  listLibraryQuery,
  patchBoard,
  patchComment,
  patchLibraryItem,
  patchProject,
  restoreBatch,
  retryFeedback,
  sessionRequest,
  sha256,
  upsertAgent,
} from "@whiteboard/shared";
import type { ServerWebSocket } from "bun";
import { Hono } from "hono";
import { ZodError, type ZodType } from "zod";
import { Agents } from "./agents";
import { Assets } from "./assets";
import { createAuth } from "./auth";
import { Boards } from "./boards";
import { Comments } from "./comments";
import { lockDataDirectory, openDatabase } from "./database";
import { HttpError } from "./errors";
import { Feedback } from "./feedback";
import { readFeedback } from "./feedback-upload";
import { contentLength, withJson } from "./http-body";
import { Library } from "./library";
import { createMcpHandler } from "./mcp";
import { Projects } from "./projects";
import { CommandQueue } from "./queue";
import { type TranscribeFetch, Transcriber } from "./transcribe";

type SocketData = {
  board: string;
  revision?: number;
  bufferedFrames: number;
  expiresAt?: number;
  expiryTimer?: ReturnType<typeof setTimeout>;
};
type Socket = ServerWebSocket<SocketData>;
type Bindings = { peer?: string };
type Identity = ReturnType<ReturnType<typeof createAuth>["authenticate"]>["identity"];

function requireAgentRegistration(identity: Identity) {
  if (identity === "browser") {
    throw new HttpError(403, "Bearer token is required for agent registration");
  }
}

const bufferedLimit = 4 * 1024 * 1024;
const csp =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; frame-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const svgCsp = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

function parse<S extends ZodType>(schema: S, body: unknown): S["_output"] {
  return schema.parse(body);
}

function asError(error: unknown) {
  if (error instanceof HttpError)
    return { status: error.status, error: error.message, ...error.details };
  if (error instanceof ZodError) {
    return { status: 400 as const, error: "Invalid request", issues: error.issues };
  }
  console.error(error);
  return { status: 500 as const, error: "Internal server error" };
}

function sessionExpired(ws: Socket) {
  if (ws.data.expiresAt === undefined || Date.now() < ws.data.expiresAt) return false;
  if (ws.readyState === 1) ws.close(4401, "Session expired");
  return true;
}

function scheduleExpiry(ws: Socket) {
  const { expiresAt } = ws.data;
  if (expiresAt === undefined || ws.readyState !== 1 || sessionExpired(ws)) return;
  ws.data.expiryTimer = setTimeout(
    () => scheduleExpiry(ws),
    Math.min(expiresAt - Date.now(), 2 ** 31 - 1),
  );
}

function send(ws: Socket, text: string) {
  if (ws.readyState !== 1 || sessionExpired(ws)) return;
  const buffered = ws.getBufferedAmount();
  if (!buffered) ws.data.bufferedFrames = 0;
  if (buffered + Buffer.byteLength(text) > bufferedLimit || ws.data.bufferedFrames >= 64) {
    ws.close(1013, "Reconnect for a snapshot");
    return;
  }
  const sent = ws.sendText(text);
  if (sent === -1) ws.data.bufferedFrames++;
  if (sent === 0) ws.close(1013, "Reconnect for a snapshot");
}

export type ServerOptions = { transcribeFetch?: TranscribeFetch };

export function startServer(
  env: Record<string, string | undefined> = process.env,
  options: ServerOptions = {},
) {
  const auth = createAuth(env);
  const lock = lockDataDirectory(auth.config.DATA_DIR);
  let db: ReturnType<typeof openDatabase> | undefined;
  try {
    db = openDatabase(auth.config.DATA_DIR);
    return serve(auth, db, () => lock.close(), options);
  } catch (error) {
    try {
      db?.close();
    } finally {
      lock.close();
    }
    throw error;
  }
}

function serve(
  auth: ReturnType<typeof createAuth>,
  db: ReturnType<typeof openDatabase>,
  releaseLock: () => void,
  options: ServerOptions,
) {
  const { config } = auth;
  const transcriber = new Transcriber(config, options.transcribeFetch);
  const projects = new Projects(db);
  const library = new Library(db);
  const comments = new Comments(db);
  const boards = new Boards(db, comments);
  const assets = new Assets(db, config.DATA_DIR);
  const targets = config.FEEDBACK_TARGETS_JSON ?? [];
  const agents = new Agents(db, boards, targets);
  const feedback = new Feedback(
    db,
    boards,
    comments,
    assets,
    agents,
    targets,
    config.PUBLIC_BASE_URL,
  );
  const queue = new CommandQueue();
  const dispatches = new Set<ReturnType<Feedback["dispatch"]>>();
  const sockets = new Map<string, Set<Socket>>();
  const app = new Hono<{ Bindings: Bindings; Variables: { identity: Identity } }>();
  const reserve = (bytes: number) => queue.reserve(bytes);

  const syncMessage = (revision: number, batchId?: string) =>
    JSON.stringify({ type: "sync_required", revision, batchId });

  async function dispatch(req: Request, stored: Parameters<Feedback["dispatch"]>[0]) {
    const { timeoutMs } = feedback.target(stored.targetId);
    // Allow for the outbound deadline and a possible wait for the next signing second.
    server.timeout(req, Math.ceil(timeoutMs / 1000) + 3);
    const result = feedback.dispatch(stored);
    dispatches.add(result);
    try {
      return await result;
    } finally {
      dispatches.delete(result);
    }
  }

  function broadcastBoardEvent(event: CommentEvent | BoardAgentEvent) {
    const message = JSON.stringify(event);
    for (const ws of sockets.get(event.boardId) ?? []) send(ws, message);
  }

  function publishAgent(boardId: string, agent: AgentSession | null) {
    broadcastBoardEvent({ type: "board:agent", boardId, agentId: agent?.id ?? null, agent });
  }

  function publishCommit(board: string, result: ReturnType<Boards["browser"]>, sender?: Socket) {
    const { ack, delta, changed } = result;
    if (sender) {
      const response = JSON.stringify(ack);
      send(
        sender,
        Buffer.byteLength(response) <= WS_LIMIT ? response : syncMessage(ack.revision, ack.batchId),
      );
    }
    if (changed) {
      let message = JSON.stringify({ type: "delta", revision: ack.revision, elements: delta });
      if (Buffer.byteLength(message) > BROADCAST_LIMIT) message = syncMessage(ack.revision);
      for (const ws of sockets.get(board) ?? []) {
        if (ws !== sender) send(ws, message);
      }
    }
    for (const comment of result.updatedComments) {
      broadcastBoardEvent({ type: "comment:updated", boardId: board, comment });
    }
    return ack;
  }

  function apply(board: string, commit: () => ReturnType<Boards["browser"]>, sender?: Socket) {
    return queue.run(board, () => publishCommit(board, commit(), sender));
  }

  function importMermaid(board: string, input: ImportMermaidRequest) {
    return queue.run(board, () =>
      boards.importMermaid(board, input, (result) => publishCommit(board, result)),
    );
  }

  function discardOrigin(
    board: string,
    origin: string,
    options: ReturnType<typeof discardOriginOptions.parse>,
  ) {
    return queue.run(board, () =>
      boards.discardOrigin(board, origin, options, (result) => publishCommit(board, result)),
    );
  }

  function addBoard(input: ReturnType<typeof createBoard.parse>) {
    if (input.feedbackTargetId) feedback.target(input.feedbackTargetId);
    return boards.create(input);
  }

  function attachAgent(
    boardId: string,
    { id, ...input }: ReturnType<typeof attachAgentInput.parse>,
  ) {
    return queue.run(boardId, () => {
      const { board, agent, affectedBoardIds } = agents.attach(boardId, id, input);
      for (const affected of affectedBoardIds) publishAgent(affected, agent);
      return { board, agent };
    });
  }

  function detachAgent(boardId: string, expectedAgentId?: string) {
    return queue.run(boardId, () => {
      const result = agents.detach(boardId, expectedAgentId);
      if (result.changed) publishAgent(boardId, null);
      return result;
    });
  }

  function listComments(board: string, filters: ReturnType<typeof listCommentsQuery.parse>) {
    boards.getBoard(board);
    return comments.list(board, filters);
  }

  function addComment(board: string, input: ReturnType<typeof createComment.parse>) {
    return queue.run(board, () => {
      boards.getBoard(board);
      const { comment, created, reopened } = comments.create(board, input);
      if (created) broadcastBoardEvent({ type: "comment:created", boardId: board, comment });
      if (reopened)
        broadcastBoardEvent({ type: "comment:updated", boardId: board, comment: reopened });
      return comment;
    });
  }

  function updateComment(
    board: string,
    commentId: string,
    input: ReturnType<typeof patchComment.parse>,
  ) {
    return queue.run(board, () => {
      const { comment, updated } = comments.patch(board, commentId, input);
      for (const entry of updated) {
        broadcastBoardEvent({ type: "comment:updated", boardId: board, comment: entry });
      }
      return comment;
    });
  }

  function deleteComment(board: string, commentId: string) {
    return queue.run(board, () => {
      const comment = comments.remove(board, commentId);
      broadcastBoardEvent({ type: "comment:deleted", boardId: board, comment });
    });
  }

  const mcp = createMcpHandler(
    {
      list_projects: () => ({ projects: projects.list() }),
      create_project: (input) => projects.create(input),
      list_boards: (filters) => ({ boards: boards.list(filters) }),
      list_library: (filters) => library.list(filters),
      list_agents: () => ({ agents: agents.list() }),
      attach_agent: ({ boardId, ...input }) => attachAgent(boardId, input),
      detach_agent: ({ boardId, expectedAgentId }) => detachAgent(boardId, expectedAgentId),
      create_board: addBoard,
      get_board_summary: ({ boardId }) => boards.summary(boardId),
      get_board_elements: ({ boardId, ...filters }) => boards.elements(boardId, filters),
      apply_board_operations: ({ boardId, ...batch }) =>
        apply(boardId, () => boards.agent(boardId, batch)),
      import_mermaid: ({ boardId, ...input }) => importMermaid(boardId, input),
      discard_origin: ({ boardId, origin, ...options }) => discardOrigin(boardId, origin, options),
      list_comments: ({ boardId, ...filters }) => ({ comments: listComments(boardId, filters) }),
      add_comment: ({ boardId, ...input }) => addComment(boardId, input),
      update_comment: ({ boardId, commentId, ...input }) =>
        updateComment(boardId, commentId, input),
      delete_comment: async ({ boardId, commentId }) => {
        await deleteComment(boardId, commentId);
        return { deleted: true };
      },
      list_feedback_deliveries: ({ boardId }) => ({
        deliveries: feedback.listWithSelection(boardId),
      }),
      get_asset_info: async ({ sha256 }) => {
        try {
          const { asset, file } = assets.get(sha256);
          if (await file.exists()) return { ...asset, available: true };
        } catch (error) {
          if (!(error instanceof HttpError && error.status === 404)) throw error;
        }
        return { sha256, available: false };
      },
    },
    reserve,
  );

  app.onError((error, c) => {
    const { status, ...payload } = asError(error);
    return c.json(payload, status);
  });
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.use("*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    auth.checkHost(c.req.raw);
    if (c.req.path.startsWith("/api/") || c.req.path === "/mcp")
      c.header("Cache-Control", "no-store");
    await next();
  });

  app.post("/api/session", async (c) => {
    const peer = c.env.peer;
    auth.checkMutationOrigin(c.req.raw, peer, true);
    const cookie = await withJson(
      c.req.raw,
      (body) => auth.session(c.req.raw, parse(sessionRequest, body).token, peer),
      reserve,
      8192,
    );
    return c.body(null, 204, { "Set-Cookie": cookie });
  });

  app.use("/api/*", async (c, next) => {
    const req = c.req.raw;
    const peer = c.env.peer;
    const { identity } = auth.authenticate(req, peer);
    c.set("identity", identity);
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
      auth.checkMutationOrigin(req, peer, identity === "browser");
    }
    await next();
  });

  app.all("/mcp", (c) => {
    const req = c.req.raw;
    const peer = c.env.peer;
    auth.checkMutationOrigin(req, peer);
    const { identity } = auth.authenticate(req, peer);
    if (identity === "browser" && req.method === "POST" && !req.headers.has("origin")) {
      auth.checkOrigin(req, peer);
    }
    return mcp(req, (name) => {
      if (name === "attach_agent") requireAgentRegistration(identity);
    });
  });

  app.get("/api/capabilities", (c) =>
    c.json({ transcribe: transcriber.enabled } satisfies ServerCapabilities),
  );
  app.post("/api/transcribe", async (c) => {
    server.timeout(c.req.raw, Math.ceil(config.STT_TIMEOUT_MS / 1000) + 10);
    return c.json(await transcriber.transcribe(c.req.raw, reserve));
  });

  app.get("/api/projects", (c) => c.json(projects.list()));
  app.post("/api/projects", (c) =>
    withJson(
      c.req.raw,
      (body) => c.json(projects.create(parse(createProject, body)), 201),
      reserve,
    ),
  );
  app.patch("/api/projects/:id", (c) =>
    withJson(
      c.req.raw,
      (body) => c.json(projects.patch(parse(id, c.req.param("id")), parse(patchProject, body))),
      reserve,
    ),
  );
  app.delete("/api/projects/:id", (c) => {
    const { force } = parse(deleteProjectQuery, c.req.query());
    projects.remove(parse(id, c.req.param("id")), force ?? false);
    return c.body(null, 204);
  });

  app.get("/api/library", (c) => c.json(library.list(parse(listLibraryQuery, c.req.query()))));
  app.post("/api/library", (c) =>
    withJson(
      c.req.raw,
      (body) => c.json(library.create(parse(createLibraryItem, body)), 201),
      reserve,
      LIBRARY_ITEM_LIMIT,
    ),
  );
  app.patch("/api/library/:id", (c) =>
    withJson(
      c.req.raw,
      (body) => c.json(library.patch(parse(id, c.req.param("id")), parse(patchLibraryItem, body))),
      reserve,
      LIBRARY_ITEM_LIMIT,
    ),
  );
  app.delete("/api/library/:id", (c) => {
    library.remove(parse(id, c.req.param("id")));
    return c.body(null, 204);
  });

  app.get("/api/agents", (c) => c.json(agents.list()));
  app.put("/api/agents/:id", (c) => {
    requireAgentRegistration(c.get("identity"));
    const agentId = parse(id, c.req.param("id"));
    return withJson(
      c.req.raw,
      (body) => {
        const { agent, affectedBoardIds } = agents.upsert(agentId, parse(upsertAgent, body));
        for (const boardId of affectedBoardIds) publishAgent(boardId, agent);
        return c.json(agent);
      },
      reserve,
    );
  });
  app.delete("/api/agents/:id", (c) => {
    requireAgentRegistration(c.get("identity"));
    const options = parse(deleteAgentQuery, c.req.query());
    const { affectedBoardIds } = agents.delete(parse(id, c.req.param("id")), options);
    for (const boardId of affectedBoardIds) publishAgent(boardId, null);
    return c.body(null, 204);
  });

  app.get("/api/boards", (c) => c.json(boards.list(parse(listBoardsQuery, c.req.query()))));
  app.post("/api/boards", (c) =>
    withJson(c.req.raw, (body) => c.json(addBoard(parse(createBoard, body)), 201), reserve),
  );
  app.patch("/api/boards/:id", (c) =>
    withJson(
      c.req.raw,
      async (body) => {
        const board = parse(id, c.req.param("id"));
        const input = parse(patchBoard, body);
        if (input.feedbackTargetId) feedback.target(input.feedbackTargetId);
        return c.json(
          await queue.run(board, () => {
            const { board: updated, agentChanged } = boards.patch(board, input);
            if (agentChanged) {
              publishAgent(board, updated.agentId ? agents.get(updated.agentId) : null);
            }
            return updated;
          }),
        );
      },
      reserve,
    ),
  );
  app.put("/api/boards/:id/agent", (c) => {
    requireAgentRegistration(c.get("identity"));
    const boardId = parse(id, c.req.param("id"));
    return withJson(
      c.req.raw,
      async (body) => c.json(await attachAgent(boardId, parse(attachAgentInput, body))),
      reserve,
    );
  });
  app.delete("/api/boards/:id/agent", async (c) => {
    const { expectedAgentId } = parse(detachAgentOptions, c.req.query());
    const { board } = await detachAgent(parse(id, c.req.param("id")), expectedAgentId);
    return c.json(board);
  });
  app.delete("/api/boards/:id", async (c) => {
    const board = parse(id, c.req.param("id"));
    await queue.run(board, () => {
      boards.remove(board);
      for (const ws of sockets.get(board) ?? []) ws.close(4404, "Board deleted");
    });
    return c.body(null, 204);
  });

  app.delete("/api/boards/:id/origins/:origin", async (c) =>
    c.json(
      await discardOrigin(
        parse(id, c.req.param("id")),
        c.req.param("origin"),
        parse(discardOriginQuery, c.req.query()),
      ),
    ),
  );

  app.get("/api/boards/:id/comments", (c) =>
    c.json(listComments(parse(id, c.req.param("id")), parse(listCommentsQuery, c.req.query()))),
  );
  app.post("/api/boards/:id/comments", (c) =>
    withJson(
      c.req.raw,
      async (body) =>
        c.json(await addComment(parse(id, c.req.param("id")), parse(createComment, body)), 201),
      reserve,
    ),
  );
  app.patch("/api/boards/:id/comments/:commentId", (c) =>
    withJson(
      c.req.raw,
      async (body) =>
        c.json(
          await updateComment(
            parse(id, c.req.param("id")),
            parse(id, c.req.param("commentId")),
            parse(patchComment, body),
          ),
        ),
      reserve,
    ),
  );
  app.delete("/api/boards/:id/comments/:commentId", async (c) => {
    await deleteComment(parse(id, c.req.param("id")), parse(id, c.req.param("commentId")));
    return c.body(null, 204);
  });

  app.get("/api/feedback-targets", (c) => c.json(feedback.metadata()));
  app.get("/api/boards/:id/feedback", (c) => c.json(feedback.list(parse(id, c.req.param("id")))));
  app.post("/api/boards/:id/feedback", async (c) => {
    const board = parse(id, c.req.param("id"));
    boards.getBoard(board);
    const input = await readFeedback(c.req.raw, assets, reserve);
    const created = await queue.run(board, () => feedback.create(board, input));
    const receipt = created.receipt ?? (await dispatch(c.req.raw, created.stored));
    return c.json(
      receipt,
      receipt.status === "pending" ? 202 : receipt.status === "delivered" ? 200 : 502,
    );
  });
  app.post("/api/boards/:id/feedback/:deliveryId/retry", async (c) => {
    const board = parse(id, c.req.param("id"));
    const delivery = parse(id, c.req.param("deliveryId"));
    const input = c.req.raw.body
      ? await withJson(c.req.raw, (body) => parse(retryFeedback, body), reserve, 1024)
      : {};
    const stored = await queue.run(board, () => feedback.retry(board, delivery, input));
    const receipt = await dispatch(c.req.raw, stored);
    return c.json(receipt, receipt.status === "delivered" ? 200 : 502);
  });

  app.get("/api/boards/:id/summary", (c) => c.json(boards.summary(parse(id, c.req.param("id")))));
  app.get("/api/boards/:id/elements", (c) =>
    c.json(
      boards.elements(parse(id, c.req.param("id")), parse(listBoardElementsQuery, c.req.query())),
    ),
  );
  app.get("/api/boards/:id", (c) =>
    c.body(boards.readJson(parse(id, c.req.param("id"))), 200, {
      "Content-Type": "application/json",
    }),
  );
  app.post("/api/boards/:id/sync", async (c) =>
    withJson(
      c.req.raw,
      async (body) => {
        const board = parse(id, c.req.param("id"));
        const batch = parse(browserBatch, body);
        return c.json(await apply(board, () => boards.browser(board, batch)));
      },
      reserve,
    ),
  );
  app.post("/api/boards/:id/batches", async (c) =>
    withJson(
      c.req.raw,
      async (body) => {
        const board = parse(id, c.req.param("id"));
        const batch = parse(agentBatch, body);
        return c.json(await apply(board, () => boards.agent(board, batch)));
      },
      reserve,
    ),
  );
  app.post("/api/boards/:id/mermaid", (c) =>
    withJson(
      c.req.raw,
      async (body) =>
        c.json(
          await importMermaid(parse(id, c.req.param("id")), parse(importMermaidRequest, body)),
        ),
      reserve,
    ),
  );
  app.get("/api/boards/:id/snapshots", (c) =>
    c.json(boards.snapshots(parse(id, c.req.param("id")))),
  );
  app.post("/api/boards/:id/snapshots/:snapshot/restore", async (c) =>
    withJson(
      c.req.raw,
      async (body) => {
        const board = parse(id, c.req.param("id"));
        const snapshot = parse(id, c.req.param("snapshot"));
        const { expectedRevision, idempotencyKey } = parse(restoreBatch, body);
        return c.json(
          await apply(board, () =>
            boards.restore(board, snapshot, expectedRevision, idempotencyKey),
          ),
        );
      },
      reserve,
    ),
  );

  app.post("/api/assets", async (c) =>
    c.json(await assets.upload(c.req.raw.body, contentLength(c.req.raw)), 201),
  );
  app.get("/api/assets/:sha256", (c) => {
    const { asset, file } = assets.get(parse(sha256, c.req.param("sha256")));
    return new Response(file, {
      headers: {
        "Content-Type": asset.mime,
        "Content-Length": String(asset.size),
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        ...(asset.mime === "image/svg+xml" ? { "Content-Security-Policy": svgCsp } : {}),
      },
    });
  });

  app.get("/favicon.ico", (c) => c.body(null, 204));
  app.get("*", async (c) => {
    const path = c.req.path;
    const root = config.WEB_DIST ?? join(import.meta.dir, "../../web/dist");
    let file: string;
    if (path === "/" || /^\/boards\/[A-Za-z0-9_-]+\/?$/.test(path)) {
      file = "index.html";
    } else if (
      /^\/(?:assets|fonts)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(path)
    ) {
      file = path.slice(1);
    } else {
      return c.notFound();
    }
    const asset = Bun.file(join(root, file));
    if (!(await asset.exists())) return c.notFound();
    return new Response(asset, {
      headers: {
        "Content-Security-Policy": csp,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": file === "index.html" ? "no-cache" : "public, max-age=31536000, immutable",
      },
    });
  });

  function listen() {
    return Bun.serve<SocketData, Record<never, never>>({
      hostname: config.HOST,
      port: config.PORT,
      maxRequestBodySize: 16 * 1024 * 1024,
      fetch(req, server) {
        const url = new URL(req.url);
        const peer = server.requestIP(req)?.address;
        const match = /^\/api\/boards\/([^/]+)\/ws$/.exec(url.pathname);
        if (!match || req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
          return app.fetch(req, { peer });
        }
        try {
          auth.checkHost(req);
          const { expiresAt } = auth.authenticate(req, peer);
          auth.checkOrigin(req, peer);
          const board = parse(id, match[1]);
          boards.getBoard(board);
          const value = url.searchParams.get("revision");
          const revision = value === null ? undefined : parse(counter, Number(value));
          if (server.upgrade(req, { data: { board, revision, bufferedFrames: 0, expiresAt } }))
            return;
          throw new HttpError(400, "WebSocket upgrade failed");
        } catch (error) {
          const { status, ...json } = asError(error);
          return Response.json(json, { status });
        }
      },
      websocket: {
        maxPayloadLength: WS_LIMIT,
        backpressureLimit: bufferedLimit,
        closeOnBackpressureLimit: true,
        open(ws) {
          const { board, revision } = ws.data;
          let current: number;
          try {
            current = boards.getBoard(board).revision;
          } catch (error) {
            if (!(error instanceof HttpError) || error.status !== 404) throw error;
            ws.close(4404, "Board deleted");
            return;
          }
          const peers = sockets.get(board) ?? new Set();
          peers.add(ws);
          sockets.set(board, peers);
          scheduleExpiry(ws);
          if (revision !== current) send(ws, syncMessage(current));
        },
        async message(ws, wire) {
          if (sessionExpired(ws)) return;
          let batchId: string | undefined;
          let release: (() => void) | undefined;
          try {
            if (typeof wire !== "string") throw new HttpError(400, "Text frame required");
            const bytes = Buffer.byteLength(wire);
            if (bytes > WS_LIMIT) throw new HttpError(413, "WebSocket frame exceeds limit");
            const raw: unknown = JSON.parse(wire);
            release = reserve(bytes);
            const batch = parse(browserBatch, raw);
            batchId = batch.batchId;
            await apply(
              ws.data.board,
              () => {
                if (sessionExpired(ws)) throw new HttpError(401, "Session expired");
                return boards.browser(ws.data.board, batch);
              },
              ws,
            );
          } catch (error) {
            const response =
              error instanceof SyntaxError
                ? { status: 400, error: "Invalid JSON" }
                : asError(error);
            send(
              ws,
              JSON.stringify({
                type: "error",
                status: response.status,
                error: response.error,
                batchId,
              }),
            );
          } finally {
            release?.();
          }
        },
        drain(ws) {
          ws.data.bufferedFrames = 0;
        },
        close(ws) {
          clearTimeout(ws.data.expiryTimer);
          const peers = sockets.get(ws.data.board);
          peers?.delete(ws);
          if (!peers?.size) sockets.delete(ws.data.board);
        },
      },
    });
  }

  feedback.recover();
  const server = listen();

  const gc = setInterval(() => {
    try {
      assets.collect();
    } catch (error) {
      console.error(error);
    }
  }, 60_000);

  let stopping: Promise<void> | undefined;
  async function stop() {
    clearInterval(gc);
    for (const peers of sockets.values()) {
      for (const ws of peers) ws.close(1001, "Server shutdown");
    }
    await server.stop(false);
    await Promise.allSettled(dispatches);
    try {
      db.close();
    } finally {
      releaseLock();
    }
  }

  return {
    url: server.url,
    assets,
    stop() {
      stopping ??= stop();
      return stopping;
    },
  };
}
