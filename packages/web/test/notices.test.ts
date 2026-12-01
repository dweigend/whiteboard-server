import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledNotice, readNotice } from "../src/licenses/bundled";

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

test("root and web build share complete font-subsetting WASM notices", () => {
  const wasm = readNotice("SubsetWasm.txt");
  expect(wasm).toContain("HarfBuzz (Old MIT)");
  expect(wasm).toContain("WOFF2 (MIT)");
  expect(wasm).toContain("Brotli (MIT)");
  expect(readFileSync(new URL("../../../THIRD_PARTY_NOTICES", import.meta.url), "utf8")).toContain(
    wasm,
  );
});
