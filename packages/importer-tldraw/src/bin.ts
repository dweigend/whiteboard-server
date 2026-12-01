#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { parseArgs } from "node:util";
import { WhiteboardClient } from "@whiteboard/shared/client";
import { convertDocument, importDocuments, parseTldraw } from "./index";

const usage =
  "Usage: whiteboard-import-tldraw [--dry-run] [--url URL] [--token TOKEN] [--project NAME] <file.tldr|file.tldraw>";

async function run() {
  const { values, positionals } = parseArgs({
    options: {
      "dry-run": { type: "boolean" },
      url: { type: "string" },
      token: { type: "string" },
      project: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [file] = positionals;
  if (!file || positionals.length !== 1) throw new Error(usage);
  const extension = extname(file).toLowerCase();
  if (extension !== ".tldr" && extension !== ".tldraw") throw new Error(usage);
  const document = parseTldraw(await readFile(file), extension);
  const conversion = await convertDocument(document, { projectName: values.project });
  const dryRun = values["dry-run"] ?? false;
  const client = dryRun
    ? undefined
    : new WhiteboardClient({
        url: values.url ?? process.env.WHITEBOARD_URL,
        token: values.token ?? process.env.WHITEBOARD_API_TOKEN,
      });
  console.log(JSON.stringify(await importDocuments([conversion], { dryRun, client }), null, 2));
}

if (import.meta.main) {
  run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
