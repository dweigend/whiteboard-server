import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import reviewed from "./reviewed.json";

const reviewedFiles = new Map(Object.entries(reviewed));

export function readNotice(file: string) {
  return readFileSync(new URL(file, import.meta.url), "utf8").trim();
}

export function bundledNotice(root: string, label: string) {
  const local = readdirSync(root)
    .filter((name) => /^(?:licen[cs]e|notice|copying)(?:[-.]|$)/i.test(name))
    .sort()
    .map((name) => readFileSync(join(root, name), "utf8").trim())
    .filter(Boolean);
  if (local.length) return local.join("\n\n");
  const checked = reviewedFiles.get(label);
  const notice = checked && readNotice(checked);
  if (notice) return notice;
  throw new Error(`Missing notice for bundled package ${label}`);
}
