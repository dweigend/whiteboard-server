#!/usr/bin/env bun
import { parseArgs } from "node:util";
import {
  agentBatch,
  boardFilters,
  createBoard,
  createComment,
  createProject,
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
  comments list <boardId> [--resolved true|false]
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
  const { values, positionals, tokens } = parseArgs({
    args,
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

  function required(option: "json" | "out") {
    const value = values[option];
    if (!value) throw new Error(`--${option} is required`);
    return value;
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
    case "comments list":
      validate(3, "resolved");
      return client.listComments(
        first,
        listCommentsQuery.parse({ resolved: values.resolved }).resolved,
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
