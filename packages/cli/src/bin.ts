#!/usr/bin/env bun
import { parseArgs } from "node:util";
import {
  agentBatch,
  boardFilters,
  createBoard,
  createComment,
  createProject,
  discardOriginQuery,
  elementFilters,
  listCommentsQuery,
  patchComment,
  restoreBatch,
} from "@whiteboard/shared";
import { WhiteboardClient } from "@whiteboard/shared/client";
import { bridgeStdio } from "./stdio";

const usage = `Usage: whiteboard [--url URL] [--token TOKEN] <command>

  projects list
  projects create <name> | --json <input>
  boards list [--json <filters>]
  boards create <name> | --json <input>
  boards summary <boardId>
  boards elements <boardId> [--json <filters>]
  boards apply <boardId> --json <batch>
  boards snapshots <boardId>
  boards restore <boardId> <snapshotId> --json <input>
  boards discard-origin <boardId> <origin> [--expected-revision REVISION]
  agents list
  agents attach <boardId> --id <id> --name <name> [--group G] [--kind K] [--link URL] [--ref REF] [--target-id TID]
  agents detach <boardId> [--expected-agent-id ID]
  agents delete <id>
  mermaid <boardId> [--file path | --source text] [--x N] [--y N] [--origin ID] [--frame-title TITLE]
  comments list <boardId> [--resolved true|false] [--kind note|ai_task] [--status open|working|done|failed]
  comments add <boardId> --json <input>
  comments update <boardId> <commentId> --json <input>
  comments delete <boardId> <commentId>
  assets upload <file>
  assets download <sha256> --out <file>
  feedback list <boardId>
  mcp --stdio

--json accepts an inline JSON object, @file, or - for stdin.
--url and --token override WHITEBOARD_URL and WHITEBOARD_API_TOKEN.
`;

const options = {
  url: { type: "string" },
  token: { type: "string" },
  json: { type: "string" },
  resolved: { type: "string" },
  kind: { type: "string" },
  status: { type: "string" },
  id: { type: "string" },
  name: { type: "string" },
  group: { type: "string" },
  link: { type: "string" },
  ref: { type: "string" },
  "target-id": { type: "string" },
  "expected-agent-id": { type: "string" },
  "expected-revision": { type: "string" },
  file: { type: "string" },
  source: { type: "string" },
  x: { type: "string" },
  y: { type: "string" },
  origin: { type: "string" },
  "frame-title": { type: "string" },
  out: { type: "string" },
  stdio: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

async function jsonInput<T>(schema: { parse(value: unknown): T }, source: string) {
  let input = source;
  if (source === "-") input = await Bun.stdin.text();
  else if (source.startsWith("@")) input = await Bun.file(source.slice(1)).text();
  try {
    return schema.parse(JSON.parse(input));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("Invalid JSON input");
    throw error;
  }
}

async function run(args: string[]) {
  // parseArgs treats separate negative numbers as ambiguous option arguments.
  const normalized: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    const next = args[index + 1];
    if (
      (arg === "--x" || arg === "--y") &&
      next?.startsWith("-") &&
      Number.isFinite(Number(next))
    ) {
      normalized.push(`${arg}=${next}`);
      index++;
    } else {
      normalized.push(arg);
    }
  }
  const { values, positionals, tokens } = parseArgs({
    args: normalized,
    options,
    allowPositionals: true,
    tokens: true,
  });
  const specified = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (specified.has(token.name)) throw new Error(`Duplicate option --${token.name}`);
    specified.add(token.name);
  }
  if (values.help || args.length === 0) {
    process.stdout.write(usage);
    return;
  }

  const client = new WhiteboardClient({
    url: values.url ?? process.env.WHITEBOARD_URL,
    token: values.token ?? process.env.WHITEBOARD_API_TOKEN,
  });

  function validate(count: number, ...allowed: string[]) {
    for (const name of specified) {
      if (name !== "url" && name !== "token" && !allowed.includes(name)) {
        throw new Error(`Unexpected option --${name}`);
      }
    }
    if (positionals.length !== count) throw new Error("Incorrect number of arguments");
  }

  function required(option: "id" | "name" | "json" | "out") {
    const value = values[option];
    if (!value) throw new Error(`--${option} is required`);
    return value;
  }

  if (positionals[0] === "mermaid") {
    validate(2, "file", "source", "x", "y", "origin", "frame-title");
    const { file, source } = values;
    if ((file === undefined) === (source === undefined)) {
      throw new Error("Specify exactly one of --file or --source");
    }
    function coordinate(axis: "x" | "y") {
      const value = values[axis];
      if (value === undefined) return undefined;
      if (!value.trim() || !Number.isFinite(Number(value))) {
        throw new Error(`--${axis} must be a finite number`);
      }
      return Number(value);
    }
    const input = {
      x: coordinate("x"),
      y: coordinate("y"),
      origin: values.origin,
      frameTitle: values["frame-title"],
    };
    return client.importMermaid(positionals[1] ?? "", {
      ...input,
      source: file === undefined ? (source ?? "") : await Bun.file(file).text(),
    });
  }

  const [group, action, first = "", second = ""] = positionals;
  switch (`${group} ${action ?? ""}`) {
    case "projects list":
      validate(2);
      return client.listProjects();
    case "projects create":
      validate(values.json === undefined ? 3 : 2, "json");
      return client.createProject(
        values.json === undefined ? { name: first } : await jsonInput(createProject, values.json),
      );
    case "boards list":
      validate(2, "json");
      return client.listBoards(
        values.json === undefined ? undefined : await jsonInput(boardFilters, values.json),
      );
    case "boards create":
      validate(values.json === undefined ? 3 : 2, "json");
      return client.createBoard(
        values.json === undefined ? { name: first } : await jsonInput(createBoard, values.json),
      );
    case "boards summary":
      validate(3);
      return client.getBoardSummary(first);
    case "boards elements":
      validate(3, "json");
      return client.getBoardElements(
        first,
        values.json === undefined ? undefined : await jsonInput(elementFilters, values.json),
      );
    case "boards apply":
      validate(3, "json");
      return client.applyBoardOperations(first, await jsonInput(agentBatch, required("json")));
    case "boards snapshots":
      validate(3);
      return client.listSnapshots(first);
    case "boards restore":
      validate(4, "json");
      return client.restoreSnapshot(first, second, await jsonInput(restoreBatch, required("json")));
    case "boards discard-origin":
      validate(4, "expected-revision");
      return client.discardOrigin(
        first,
        second,
        discardOriginQuery.parse({
          expectedRevision: values["expected-revision"],
        }),
      );
    case "agents list":
      validate(2);
      return client.listAgents();
    case "agents attach":
      validate(3, "id", "name", "group", "kind", "link", "ref", "target-id");
      return client.attachAgent(first, required("id"), {
        name: required("name"),
        group: values.group,
        kind: values.kind,
        link: values.link,
        ref: values.ref,
        targetId: values["target-id"],
      });
    case "agents detach":
      validate(3, "expected-agent-id");
      return client.detachAgent(first, values["expected-agent-id"]);
    case "agents delete":
      validate(3);
      await client.deleteAgent(first);
      return { deleted: true };
    case "comments list":
      validate(3, "resolved", "kind", "status");
      return client.listComments(
        first,
        listCommentsQuery.parse({
          resolved: values.resolved,
          kind: values.kind,
          status: values.status,
        }),
      );
    case "comments add":
      validate(3, "json");
      return client.addComment(first, await jsonInput(createComment, required("json")));
    case "comments update":
      validate(4, "json");
      return client.updateComment(first, second, await jsonInput(patchComment, required("json")));
    case "comments delete":
      validate(4);
      await client.deleteComment(first, second);
      return { deleted: true };
    case "assets upload":
      validate(3);
      return client.uploadAsset(await Bun.file(first).bytes());
    case "assets download": {
      validate(3, "out");
      const out = required("out");
      const size = await Bun.write(out, await client.downloadAsset(first));
      return { sha256: first, out, size };
    }
    case "feedback list":
      validate(3);
      return client.listFeedbackDeliveries(first);
    case "mcp ":
      validate(1, "stdio");
      if (!values.stdio) throw new Error("--stdio is required");
      return bridgeStdio(client);
    default:
      throw new Error("Unknown command");
  }
}

try {
  const result = await run(process.argv.slice(2));
  if (result !== undefined) process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stderr.write(`whiteboard: ${error instanceof Error ? error.message : String(error)}\n`);
  process.stderr.write("Run whiteboard --help for usage.\n");
  process.exitCode = 1;
}
