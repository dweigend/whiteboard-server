import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import reviewed from "./reviewed.json";

const reviewedFiles = new Map(Object.entries(reviewed));

export function readNotice(file: string) {
  return readFileSync(new URL(file, import.meta.url), "utf8").trim();
}

export function reviewedNotice(label: string) {
  const checked = reviewedFiles.get(label);
  const notice = checked && readNotice(checked);
  if (notice) return notice;
  throw new Error(`Missing notice for bundled package ${label}`);
}

export function bundledNotice(root: string, label: string) {
  const local = readdirSync(root)
    .filter((name) => /^(?:licen[cs]e|notice|copying)(?:[-.]|$)/i.test(name))
    .sort()
    .map((name) => readFileSync(join(root, name), "utf8").trim())
    .filter(Boolean);
  return local.length ? local.join("\n\n") : reviewedNotice(label);
}

// Some packages ship prebuilt files that already contain other packages. These
// have no module path of their own, but esbuild leaves a source comment for each.
export function embeddedPackages(code: string) {
  const labels = new Set<string>();
  for (const [, version, name] of code.matchAll(
    /^\/\/ \S*node_modules\/\.pnpm\/(?:@[^@/\s]+|[^@/\s]+)@([^_()/\s]+)[^/\s]*\/node_modules\/((?:@[^/\s]+\/)?[^/\s]+)\//gm,
  )) {
    labels.add(`${name} ${version}`);
  }
  return labels;
}
