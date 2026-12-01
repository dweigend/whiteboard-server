# whiteboard-server

David's personal self-hosted whiteboard server for **Excalidraw** and **AI agent workflows** — designed from day one as a clean, modular, MIT-licensed TypeScript monorepo so you can take and reuse whatever parts you need for your own application.

## Why this project exists

- **Single lightweight container (~50–100 MB idle RSS):** Runs on Bun + Hono + `bun:sqlite` + native WebSockets. No headless browser or Electron daemon required for AI agents.
- **Built for human + AI agent collaboration:** Coding agents read and edit persistent project boards directly over REST, CLI, or MCP while your browser stays in sync in real time.
- **Modular by design:** Every layer — shared Excalidraw reconciliation & semantic DSL, sync server, web UI, MCP/CLI client, and offline `.tldr` importer — lives in its own cleanly bounded package.
- **100% open & self-hosted:** MIT-licensed codebase built on `@excalidraw/excalidraw` (MIT), with externalized binary assets (zero Base64 bloat in SQLite or WebSocket frames).

## Modules

| Package | Responsibility | Reusable standalone? |
| --- | --- | --- |
| `packages/shared` | 100% DOM-free Zod schemas, sync protocol, Excalidraw element reconciler, compact semantic agent DSL, typed HTTP client | Yes |
| `packages/server` | Bun + Hono + `bun:sqlite` (WAL) server: REST API, WebSocket live sync, externalized asset store, Streamable HTTP MCP, comment threads, SSRF-safe feedback webhooks | Yes |
| `packages/web` | React + Vite + `@excalidraw/excalidraw` frontend with real-time sync, project/board sidebar, comments, and "Send to Agent" feedback | Yes |
| `packages/cli` | Thin stateless CLI + `mcp --stdio` subcommand over the server HTTP API (never touches SQLite directly) | Yes |
| `packages/importer-tldraw` | Standalone MIT offline parser converting official `.tldr`/`.tldraw` files via the public server API | Yes |

## Quick Start (Development)

Requires [Bun](https://bun.sh) `>= 1.3`.

```bash
bun install
bun run verify
```

For the Chromium sync and app checks, use the Playwright browser installed by
`bunx playwright install chromium` or set `CHROMIUM_EXECUTABLE` to an existing
Chromium executable.

```bash
heavy-slot bun run --cwd packages/web build
heavy-slot bun run verify:browser
```

Architecture & contracts: see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Inspiration & Credits

This project is built on top of and inspired by great open-source work in the infinite-canvas ecosystem:

- **[Excalidraw](https://github.com/excalidraw/excalidraw)** (MIT) — the battle-tested infinite-canvas editor engine powering the frontend.
- **[Excaliself](https://github.com/maciekzygmunt/excaliself)** (MIT) — inspiration for self-hosted workspaces, element-anchored comment threads, and reconciliation testing.
- **[CollabMD](https://github.com/andes90/collabmd)** (MIT) — inspiration for revision-checked direct agent mutations and automated layout diagnostics.
- **[yctimlin/mcp_excalidraw](https://github.com/yctimlin/mcp_excalidraw)** (MIT) — inspiration for compact agent DSLs and browserless SVG/PNG previews.
- **[next-ai-draw-io](https://github.com/DayuanJiang/next-ai-draw-io)** (Apache-2.0) — inspiration for selection-scoped in-app AI edits with per-action undo.
- **[diacea](https://github.com/KyleKing/diacea)** (MIT) — reference for `.tldr` to Excalidraw geometry conversion.

## License

Project code is licensed under the [MIT License](LICENSE). Third-party dependencies follow a reviewed permissive allowlist (`MIT`, `Apache-2.0`, `BSD`, `ISC`, `CC0-1.0`, `Zlib`), documented in `THIRD_PARTY_NOTICES`.
