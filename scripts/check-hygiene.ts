import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const IGNORE_DIRS = new Set([".git", "node_modules", "dist", "build", "coverage", ".vite"]);
const FORBIDDEN_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "private home path", regex: /\/home\/[a-z0-9_-]+\//i },
  { name: "macOS home path", regex: /\/Users\/[a-z0-9_-]+\//i },
  { name: "tailnet hostname", regex: /\.tail[a-z0-9]+\.ts\.net/i },
];
const FORBIDDEN_EXTENSIONS = [
  ".tar.gz",
  ".tldr",
  ".tldraw",
  ".sqlite",
  ".sqlite-wal",
  ".sqlite-shm",
  ".local",
  ".local.md",
];

const violations: string[] = [];

function walk(dir: string): void {
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const rel = relative(ROOT, full);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
      continue;
    }
    const dotenv = entry === ".env" || (entry.startsWith(".env.") && entry !== ".env.example");
    if (dotenv || FORBIDDEN_EXTENSIONS.some((ext) => rel.endsWith(ext))) {
      violations.push(`Forbidden file in public repo: ${rel}`);
      continue;
    }
    if (rel === "scripts/check-hygiene.ts" || st.size > 2 * 1024 * 1024) continue;
    const text = readFileSync(full, "utf8");
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.regex.test(text)) {
        violations.push(`Forbidden ${rule.name} in ${rel}`);
      }
    }
  }
}

walk(ROOT);

if (violations.length > 0) {
  console.error(`Hygiene check failed:\n${violations.map((v) => `  - ${v}`).join("\n")}`);
  process.exit(1);
}
console.log("Hygiene check passed.");
