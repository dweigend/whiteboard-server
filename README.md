# whiteboard-server

Whiteboard Server is my personal, self-hosted Excalidraw setup. I built it to make it easier to work with AI agents on an infinite canvas. The canvas fills the window, and edits sync across browsers and agents in real time.

Bun serves the web app and API, SQLite stores boards, and WebSockets carry live edits. The Docker Compose service has a 512 MiB memory cap. The server runs without a headless browser or embedded LLM keys. Agents connect over HTTP and can work while the board is closed. [Deployment guide](docs/DEPLOYMENT.md)

## What you can do

- **Hand off part of a board with Magic Pen.** Press **Shift+M** and pin an asynchronous AI task to a selection, element, point, or board. Bind an agent session to the board. The attached agent interprets `/picture`, `/style`, `/mermaid`, and `/research` as prompt suggestions. Use `@Frame` to reference a frame. A snapshot gives the agent visual context. Discard its tagged edits by `origin` in one reversible action.
- **Dictate a prompt or share the board.** Use the microphone in AI dialogs with an optional OpenAI-compatible transcription endpoint or the browser's speech recognition. Copy any board's link from the Boards list.
- **Collect moodboard references.** Press **Shift+I** and click to set an Insertion Mark. Imported images are resized and placed in a grid, with their source and dominant colors recorded. The [Whiteboard Collector](extensions/browser-collector/) extension adds per-window Board Mode, a 300 ms hold-to-collect gesture, and region capture. Moodboard reference frames make collections discoverable in agent summaries, and the server-backed library keeps reusable elements available across browsers.
- **Edit boards from an agent or script.** Connect to Streamable HTTP at `/mcp`, use the stateless CLI and MCP stdio bridge, or call the REST API. Turn Mermaid diagrams into editable board elements with `import_mermaid`, or import existing `.tldr` and `.tldraw` drawings with the standalone MIT importer.

![Dark API Architecture board with callouts for the bound Design Agent, the voice and Mermaid prompt, and the Brand Palette reference frame](docs/images/magic-pen-agents.png)

*See which agent is bound, type or dictate a task, and use `@[Brand Palette]` to give it a reference.*

![Dark Coastal Moodboard with three collected illustrations, a violet insertion mark, a Color & Light reference frame, and the Collector popup in Board Mode](docs/images/moodboard-collector.png)

*Collect images at an insertion mark or send them to a reference frame for `/style`. The Collector sizes the images and records their dominant colors.*

![Dark System Overview board with callouts for its copy-link button and the three reusable diagram blocks in the personal Library](docs/images/boards-library.png)

*Copy a board link to attach an agent. Reuse diagram blocks from the personal Library or through MCP.*

## Mermaid imports

`import_mermaid` supports flowcharts (`flowchart` or `graph`) with node shapes, labeled edges, and single-level subgraphs. It also supports `sequenceDiagram` with participants, messages, and notes, and `classDiagram` with classes, members, and relationships. The importer skips styling and click directives in flowcharts and class diagrams.

## Modules

| Package | Responsibility | Reusable standalone? |
| --- | --- | --- |
| `packages/shared` | 100% DOM-free Zod schemas, sync protocol, Excalidraw element reconciler, compact semantic agent DSL, typed HTTP client | Yes |
| `packages/server` | Bun + Hono + `bun:sqlite` (WAL) server: REST API, WebSocket live sync, externalized asset store, Streamable HTTP MCP, comment threads, SSRF-safe feedback webhooks | Yes |
| `packages/web` | React + Vite + `@excalidraw/excalidraw` frontend with real-time sync, a minimal canvas-first interface, Magic Pen tasks for AI agents, reference frames, and a personal server-backed library | Yes |
| `packages/cli` | Thin stateless CLI + `mcp --stdio` subcommand over the server HTTP API (never touches SQLite directly) | Yes |
| `packages/importer-tldraw` | Standalone MIT offline parser converting official `.tldr`/`.tldraw` files via the public server API | Yes |
| `extensions/browser-collector` | Unpacked Manifest V3 extension for collecting web images and regions | Requires an open Whiteboard tab |

## Development

Requires [Bun](https://bun.sh) `>= 1.3`.

```bash
bun install
bun run verify
```

For the Chromium sync and app checks, use the Playwright browser installed by
`bunx playwright install chromium` or set `CHROMIUM_EXECUTABLE` to an existing
Chromium executable.

```bash
bun run --cwd packages/web build
bun run verify:browser
```

See the [architecture and contracts](docs/ARCHITECTURE.md) for sync, storage, and API behavior.

## Inspiration & Credits

This project is built on top of and inspired by great open-source work in the infinite-canvas ecosystem:

- **[Excalidraw](https://github.com/excalidraw/excalidraw)** (MIT) — the battle-tested infinite-canvas editor engine powering the frontend.
- **[Excaliself](https://github.com/maciekzygmunt/excaliself)** (MIT) — inspiration for self-hosted workspaces, element-anchored comment threads, and reconciliation testing.
- **[CollabMD](https://github.com/andes90/collabmd)** (MIT) — inspiration for revision-checked direct agent mutations and automated layout diagnostics.
- **[yctimlin/mcp_excalidraw](https://github.com/yctimlin/mcp_excalidraw)** (MIT) — inspiration for compact agent DSLs and browserless SVG/PNG previews.
- **[next-ai-draw-io](https://github.com/DayuanJiang/next-ai-draw-io)** (Apache-2.0) — inspiration for selection-scoped in-app AI edits with per-action undo.
- **[diacea](https://github.com/KyleKing/diacea)** (MIT) — reference for `.tldr` to Excalidraw geometry conversion.

## License

Project code uses the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES) for dependency and font licenses.
