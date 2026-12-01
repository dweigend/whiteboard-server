import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import {
  bundledNotice,
  embeddedPackages,
  readNotice,
  reviewedNotice,
} from "./src/licenses/bundled";

const fontPath = "fonts/Board/Roboto-v30.woff2";
const noMermaid = "\0whiteboard-no-mermaid";
const fontFile = new URL(
  "./files/roboto-latin-400-normal.woff2",
  import.meta.resolve("@fontsource/roboto/package.json"),
);

export default defineConfig({
  build: { assetsInlineLimit: 0 },
  plugins: [
    {
      name: "whiteboard-excalidraw-assets",
      enforce: "pre",
      resolveId(id, importer) {
        // Excalidraw's own Mermaid menu and paste insert images without uploading them.
        // Only the board's import dialog gets the real package.
        if (
          id === "@excalidraw/mermaid-to-excalidraw" &&
          importer?.includes("/@excalidraw/excalidraw/")
        ) {
          return noMermaid;
        }
        if (id === `/${fontPath}`) return fontFile.pathname;
      },
      load(id) {
        if (id === noMermaid) {
          return "export function parseMermaidToExcalidraw() { throw new Error('Use the Mermaid button above the board instead.'); }";
        }
      },
      transform(code, id) {
        if (!id.includes("/@excalidraw/excalidraw/dist/") || !/\.(?:js|css)$/.test(id)) return;
        return (
          code
            .replaceAll(
              /\.\/fonts\/[\w./-]+\.woff2/g,
              `${id.endsWith(".css") ? "/" : "./"}${fontPath}`,
            )
            // Keep Excalidraw's configured asset path as the only source for fonts.
            .replace(
              /return (\w+)\.push\(new URL\(\w+,\w+\.ASSETS_FALLBACK_URL\)\),\1/,
              "return $1",
            )
        );
      },
      generateBundle(_options, bundle) {
        this.emitFile({ type: "asset", fileName: fontPath, source: readFileSync(fontFile) });
        const licences = new Map([
          ["Excalidraw 0.18.1", readNotice("Excalidraw.txt")],
          ["Excalidraw 0.18.1 font-subsetting WASM", readNotice("SubsetWasm.txt")],
          ["Roboto v30 - Copyright Google", readNotice("Roboto.txt")],
        ]);
        for (const output of Object.values(bundle)) {
          if (output.type !== "chunk") continue;
          for (const module of Object.keys(output.modules)) {
            const path = /^(.*\/node_modules\/)((?:@[^/]+\/)?[^/]+)\//.exec(
              module.replace(/^\0/, ""),
            );
            if (!path || path[2] === "@excalidraw/excalidraw") continue;
            for (const label of embeddedPackages(this.getModuleInfo(module)?.code ?? "")) {
              if (!licences.has(label)) licences.set(label, reviewedNotice(label));
            }
            const root = path[1] + (path[2] ?? "");
            const pkg = JSON.parse(readFileSync(`${root}/package.json`, "utf8")) as {
              name: string;
              version: string;
            };
            const label = `${pkg.name} ${pkg.version}`;
            if (licences.has(label)) continue;
            licences.set(label, bundledNotice(root, label));
          }
        }
        this.emitFile({
          type: "asset",
          fileName: "assets/licenses.txt",
          source: [...licences]
            .sort()
            .map(([name, text]) => `--- ${name} ---\n\n${text.trim()}`)
            .join("\n\n"),
        });
      },
    },
  ],
});
