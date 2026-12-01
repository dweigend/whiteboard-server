# AGENTS.md

Repository rules for contributors and coding agents working on `whiteboard-server`.

## 1. Architecture Boundaries (Strict One-Way DAG)

- Dependency direction: `packages/web`, `packages/server`, `packages/cli`, `packages/importer-tldraw` → `packages/shared`. Never the reverse.
- `packages/shared` must remain **100% DOM-free** (pure TypeScript + Zod, zero browser or `@excalidraw/excalidraw` runtime imports).
- `packages/server` is the sole owner of SQLite (`bun:sqlite`), the asset store, board revisions, and outbound side effects. It must never import `packages/web`, `packages/cli`, or browser DOM packages.
- `packages/cli` and `packages/importer-tldraw` are stateless HTTP clients of `packages/server`. They must never open SQLite directly.
- `packages/web` is the only package allowed to import `@excalidraw/excalidraw` at runtime.

## 2. Coding Standards & Validation

- Runtime & package manager: **Bun** (`bun install`, `bun test`, `bun run verify`).
- TypeScript `strict: true` with `noUncheckedIndexedAccess: true`. Avoid `any`; justify any unavoidable escape hatch with a brief comment.
- Formatting & linting: **Biome** (`bun run lint`).
- Validate every external boundary (REST, WebSocket, MCP, ENV, importer inputs) using Zod schemas from `packages/shared`.
- Keep functions small, cohesive, and explicit about error codes (`400`, `401`, `403`, `409`, `413`).
- Never store Base64 image data in SQLite board scenes or WebSocket frames.

## 3. Open-Source & License Hygiene

- Never commit private host paths, personal server names, credentials, secrets, `.local` files, private board backups, or AI attribution in commits or PRs.
- Project code is MIT. Third-party dependencies must match the permissive allowlist (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `CC0-1.0`, `Zlib`, `0BSD`). Proprietary, source-available (including `tldraw`), and copyleft packages are forbidden.

## 4. Workflow & Verification

- Never develop directly on `main`. Work on focused feature branches (`feat/...`, `fix/...`, `docs/...`, `refactor/...`).
- Use Conventional Commits (`feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`).
- Before opening a PR or claiming completion, run `bun run verify` and report exact commands and exit codes. For UI or sync changes, also verify rendered behavior and interactions in a real browser.
