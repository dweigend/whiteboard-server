import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const NODE_MODULES = join(ROOT, "node_modules");

const ALLOWED_TOKENS = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "CC0-1.0",
  "Zlib",
  "0BSD",
  "BlueOak-1.0.0",
  "Python-2.0",
  "Unlicense",
  "CC-BY-4.0",
  "MPL-2.0", // only permitted in dual-licensed expressions like "(MPL-2.0 OR Apache-2.0)"
]);

const FORBIDDEN_PACKAGES = new Set([
  "tldraw",
  "@tldraw/tldraw",
  "@tldraw/tlschema",
  "@tldraw/sync",
]);

function isAllowedExpression(expr: string): boolean {
  const cleaned = expr.replace(/[()]/g, " ").trim();
  if (!cleaned) return false;
  // Support OR expressions: at least one branch must be fully allowed (excluding standalone MPL-2.0)
  const orBranches = cleaned.split(/\s+OR\s+/i);
  return orBranches.some((branch) => {
    const andParts = branch.split(/\s+AND\s+/i).map((p) => p.trim());
    return andParts.every((p) => p !== "MPL-2.0" && ALLOWED_TOKENS.has(p));
  });
}

if (!existsSync(NODE_MODULES)) {
  console.log("License check skipped (no node_modules installed yet).");
  process.exit(0);
}

const violations: string[] = [];
const warnings: string[] = [];

function checkPkgDir(pkgDir: string, pkgName: string): void {
  if (FORBIDDEN_PACKAGES.has(pkgName)) {
    violations.push(`Forbidden package: ${pkgName}`);
    return;
  }
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) return;
  const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
    name?: string;
    version?: string;
    license?: string | { type?: string };
  };
  const lic = typeof pkg.license === "string" ? pkg.license : pkg.license?.type;
  if (!lic) {
    warnings.push(`Missing license field: ${pkgName}@${pkg.version ?? "?"}`);
    return;
  }
  if (!isAllowedExpression(lic)) {
    violations.push(`Disallowed license "${lic}" on ${pkgName}@${pkg.version ?? "?"}`);
  }
}

for (const entry of readdirSync(NODE_MODULES)) {
  if (entry.startsWith(".")) continue;
  const full = join(NODE_MODULES, entry);
  if (entry.startsWith("@")) {
    for (const sub of readdirSync(full)) {
      checkPkgDir(join(full, sub), `${entry}/${sub}`);
    }
  } else {
    checkPkgDir(full, entry);
  }
}

if (warnings.length > 0) {
  console.warn(
    `License warnings (${warnings.length}):\n${warnings
      .slice(0, 10)
      .map((w) => `  - ${w}`)
      .join("\n")}`,
  );
}
if (violations.length > 0) {
  console.error(`License check failed:\n${violations.map((v) => `  - ${v}`).join("\n")}`);
  process.exit(1);
}
console.log("License allowlist check passed.");
