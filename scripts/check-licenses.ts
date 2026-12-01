import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const allowed = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "CC0-1.0",
  "Zlib",
  "0BSD",
]);
const reviewed = new Map([
  ["fuzzy@0.1.3", { file: "LICENSE-MIT", license: "MIT" }],
  ["khroma@2.1.0", { file: "license", license: "MIT" }],
]);

function isAllowedExpression(expression: string): boolean {
  const tokens = expression.match(/[^\s()]+|[()]/g) ?? [];
  let cursor = 0;
  let invalid = false;

  function term(): boolean {
    const token = tokens[cursor++];
    if (token === "(") {
      const value = disjunction();
      if (tokens[cursor++] !== ")") invalid = true;
      return value;
    }
    if (!token || [")", "AND", "OR", "WITH"].includes(token)) {
      invalid = true;
      return false;
    }
    return allowed.has(token);
  }

  function conjunction(): boolean {
    let value = term();
    while (tokens[cursor] === "AND") {
      cursor++;
      const next = term();
      value = value && next;
    }
    return value;
  }

  function disjunction(): boolean {
    let value = conjunction();
    while (tokens[cursor] === "OR") {
      cursor++;
      const next = conjunction();
      value = value || next;
    }
    return value;
  }

  const value = disjunction();
  return value && !invalid && cursor === tokens.length;
}

const seen = new Set<string>();
const violations: string[] = [];

function checkPackage(path: string) {
  const manifest = join(path, "package.json");
  if (!existsSync(manifest)) return;
  const dir = realpathSync(path);
  if (seen.has(dir)) return;
  seen.add(dir);
  const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
    name: string;
    version: string;
    license?: string | { type?: string };
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  const id = `${pkg.name}@${pkg.version}`;
  if (pkg.name === "tldraw" || pkg.name.startsWith("@tldraw/")) {
    violations.push(`Forbidden package ${id}`);
  }
  const detected = reviewed.get(id);
  const license = typeof pkg.license === "string" ? pkg.license : pkg.license?.type;
  const expression =
    license ?? (detected && existsSync(join(dir, detected.file)) ? detected.license : "");
  if (!isAllowedExpression(expression))
    violations.push(`${id} has a missing or disallowed license (${expression})`);
  for (const name of Object.keys({
    ...pkg.dependencies,
    ...pkg.optionalDependencies,
    ...pkg.peerDependencies,
  })) {
    for (let ancestor = dir; ancestor !== dirname(ancestor); ancestor = dirname(ancestor)) {
      const candidate = join(ancestor, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) {
        checkPackage(candidate);
        break;
      }
    }
  }
}

function checkModules(directory: string) {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (entry.startsWith("@")) {
      for (const name of readdirSync(path)) checkPackage(join(path, name));
    } else if (!entry.startsWith(".")) {
      checkPackage(path);
    }
  }
}

if (!existsSync("node_modules")) throw new Error("Run bun install before checking licenses");
checkModules("node_modules");
for (const workspace of readdirSync("packages"))
  checkModules(resolve("packages", workspace, "node_modules"));
if (violations.length) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`License allowlist check passed for ${seen.size} installed package instances.`);
}
