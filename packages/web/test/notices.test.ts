import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundledNotice,
  embeddedPackages,
  readNotice,
  reviewedNotice,
} from "../src/licenses/bundled";

test("bundled notices require a nonempty local or version-matched upstream text", () => {
  const directory = mkdtempSync(join(tmpdir(), "whiteboard-license-"));
  try {
    expect(bundledNotice(directory, "@radix-ui/react-popover 1.1.6")).toContain("2022 WorkOS");
    expect(bundledNotice(directory, "react-remove-scroll-bar 2.3.8")).toContain("Anton Korzunov");
    expect(() => bundledNotice(directory, "@radix-ui/react-popover 1.1.7")).toThrow(
      "Missing notice",
    );
    writeFileSync(join(directory, "LICENSE"), "\n");
    expect(() => bundledNotice(directory, "unknown 1.0.0")).toThrow("Missing notice");
    writeFileSync(join(directory, "LICENSE"), "Local notice text");
    expect(bundledNotice(directory, "unknown 1.0.0")).toBe("Local notice text");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("packages embedded in prebuilt bundles need a reviewed notice", () => {
  const embedded = embeddedPackages(
    [
      "// ../../node_modules/.pnpm/fastdom@1.0.12/node_modules/fastdom/fastdom.js",
      "// ../../node_modules/.pnpm/@radix-ui+react-arrow@1.1.2_react@19.1.1/node_modules/@radix-ui/react-arrow/dist/index.js",
      'const path = "node_modules/.pnpm/ignored@1.0.0/node_modules/ignored/index.js";',
    ].join("\n"),
  );
  expect([...embedded]).toEqual(["fastdom 1.0.12", "@radix-ui/react-arrow 1.1.2"]);
  for (const label of embedded) expect(reviewedNotice(label)).not.toBe("");
  expect(() => reviewedNotice("fastdom 1.0.13")).toThrow("Missing notice");
});

test("root and web build share complete font-subsetting WASM notices", () => {
  const wasm = readNotice("SubsetWasm.txt");
  expect(wasm).toContain("HarfBuzz (Old MIT)");
  expect(wasm).toContain("WOFF2 (MIT)");
  expect(wasm).toContain("Brotli (MIT)");
  expect(readFileSync(new URL("../../../THIRD_PARTY_NOTICES", import.meta.url), "utf8")).toContain(
    wasm,
  );
});
