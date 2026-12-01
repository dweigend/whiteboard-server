# whiteboard-server

Whiteboard Server is a self-hosted Excalidraw canvas that you and your AI agents can edit together. The canvas fills the window, and edits sync across browsers and agents in real time.

## What you can do

- **Hand off part of a board with Magic Pen.** Pin an asynchronous AI task to a selection, element, point, or board. A snapshot gives the agent visual context. Discard an agent's tagged result by origin in one reversible edit.
- **Keep references on the canvas.** Use Moodboard reference frames to mark material that agents can find in board summaries. Save reusable elements in your personal, server-backed library and insert them from any connected browser.
- **Edit boards from an agent or script.** Connect over Streamable HTTP at `/mcp`, use the stateless CLI and MCP stdio bridge, or call the REST API. Agents can turn Mermaid diagrams into editable board elements with the server-side `import_mermaid` tool.
- **Bring existing drawings.** The standalone MIT importer reads `.tldr` and `.tldraw` files and imports them through the server API.

Run the app and API in one container with Bun, SQLite, and WebSockets. Agents connect over HTTP and can work while the browser is closed. Follow the [deployment guide](docs/DEPLOYMENT.md) to start with Docker Compose, configure authentication, connect agents, and back up your boards.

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
