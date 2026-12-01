# Architecture Specification (`whiteboard-server`)

## 1. Goals, License & Runtime

- **License policy:** Project code is **MIT**. Third-party dependencies must conform to a reviewed permissive allowlist (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `CC0-1.0`, `Zlib`, `0BSD`), verified automatically in CI and documented in `THIRD_PARTY_NOTICES` (including bundled fonts). Source-available (`tldraw`), proprietary, and copyleft packages are prohibited.
- **Canvas engine:** `@excalidraw/excalidraw@0.18.1` (MIT, pinned, locally bundled fonts via `EXCALIDRAW_ASSET_PATH` with `font-src 'self'` CSP — zero external font requests).
- **Single-process runtime:** **Bun** + **Hono** + **`bun:sqlite`** (WAL) + native **`Bun.serve`** WebSockets. No Electron, no headless browser daemon, no separate HTTP MCP process, no CRDT.
- **Resource target:** ~40–100 MB idle RSS, `512 MB` Docker container memory limit, non-root container user, `/healthz`, graceful shutdown.

## 2. Package Layout & One-Way DAG

```text
packages/
├── shared/           # 100% DOM-free: Zod schemas, sync protocol, Excalidraw 0.18.1 reconciler,
│                     # semantic agent DSL schemas & font metrics, shared MCP tool registry, typed HTTP client
├── server/           # Sole owner of SQLite (WAL), asset store, revisions, REST API, WebSockets,
│                     # Streamable HTTP MCP, comment threads, feedback webhook dispatcher
├── web/              # React + Vite + @excalidraw/excalidraw@0.18.1 (only Excalidraw runtime import)
├── cli/              # Stateless CLI + `mcp --stdio` subcommand (HTTP client only, never touches SQLite)
└── importer-tldraw/  # Standalone MIT offline parser for official `.tldr`/`.tldraw` files → Server HTTP API
```

Strict DAG: `{web, server, cli, importer-tldraw}` → `shared`.

## 3. Core Contracts

### 3.1 Sync, Concurrency & Conflict Resolution
- **Serialized per-board command path:** Every write (Browser WS, REST, MCP, In-App AI, Importer) executes inside a serialized per-board queue and commits atomically in one `bun:sqlite` transaction (element changes + monotonic `board.revision = revision + 1`) before ACK and broadcast.
- **Excalidraw `0.18.1` LWW rule:** Higher `version` wins; on equal `version`, the **lower `versionNonce`** wins (matching upstream `shouldDiscardRemoteElement`). Element z-order uses Excalidraw's `index` field. Remote updates in the browser apply via `updateScene({ captureUpdate: CaptureUpdateAction.NEVER })` so remote edits stay out of the local undo stack.
- **Browser writes (WebSocket):** Send full changed elements with `{ batchId, senderClientId, baseRevision, elements }`. Server applies LWW and deterministic reference repair (`boundElements`, `containerId`, `startBinding`, `endBinding`, `frameId`) inside the same transaction. Server returns `{ batchId, revision, accepted, canonicalElements[] }` directly to the sender (rejected or repaired elements are **never** suppressed by echo filtering). Clients capture the base revision with the edit. A replayed or unchanged ACK sets `replayed: true`, so a client behind that revision loads a fresh snapshot.
- **Agent / AI / Import writes (REST / MCP):** Use `expectedVersion` per updated/deleted element (or `baseRevision`) plus `idempotencyKey` for creates/retries. On version mismatch or invalid references, the server rejects the entire batch atomically with `409 Conflict` (returning current elements + `currentRevision`) or `400`.
- **Compact tombstones:** Missing elements never delete. Deletions record `id`, `version`, `versionNonce`, `deletedAt`, and `deletedRevision`. Browser undo can restore a deleted element with a higher version after observing its deletion revision.
- **Restore points (forward batch):** Before each agent/AI batch or import (coalesced per job), the server stores a bounded restore point (max 20 per board). Restoring executes as a **new forward batch** (`expectedRevision` checked, pre-restore snapshot saved, restored elements receive `version` strictly greater than current & tombstone versions, newer elements receive explicit tombstones, revision increments once and broadcasts).
- **Oversize batches (>2 MB WS cap):** Batches exceeding the 2 MB WebSocket frame limit are submitted via HTTP POST (`16 MB` JSON body cap) with the same `batchId` to the same mutation service. When a broadcast delta would exceed `1.5 MB`, the server broadcasts `{ type: "sync_required", revision }` so clients fetch `GET /api/boards/:id`.

### 3.2 Auth, Trust & SSRF-Safe "Send to Agent" Feedback
- **Single-operator trust model:** Default bind is `127.0.0.1`. Binding wider (including `0.0.0.0` in Docker) fails startup if `AUTH_MODE=none`.
- **`AUTH_MODE=none|token|proxy-header`:**
  - Agents / CLI / MCP authenticate with `Authorization: Bearer <WHITEBOARD_API_TOKEN>` (does not require `Origin` or proxy peer IP).
  - Browsers use `HttpOnly; SameSite=Lax` session cookies (`Secure=auto` based on HTTPS / `X-Forwarded-Proto`, with explicit override) or `proxy-header` mode.
  - `proxy-header` mode **fails startup** unless both `TRUSTED_PROXY_IPS` and `ALLOWED_PROXY_USERS` are non-empty; proxy identity headers are accepted only from raw socket peers in `TRUSTED_PROXY_IPS` matching `ALLOWED_PROXY_USERS`.
  - `Host` allowlist is enforced on **all** requests (including `GET`, preventing DNS rebinding; narrow `/healthz` exception). Mutations check any supplied `Origin` and reject cross-site Fetch Metadata. Cookie/proxy-auth mutations and WebSocket upgrades require an allowed origin. JSON mutation routes require `Content-Type: application/json`.
- **Feedback routing (`Browser → Server → Operator Target`):**
  - Operators configure named targets exclusively via server ENV (`FEEDBACK_TARGETS_JSON: [{ id, name?, url, format?: "multipart" | "json", secret?, signatureHeader?, signaturePrefix?, timeoutMs? }]`). Boards store only `feedbackTargetId` (never raw URLs or secrets). Explicitly configured private/loopback targets are permitted; HTTP redirects are disabled.
  - Wire transport supports two operator-selected modes per target:
    - `multipart` (default): `multipart/form-data` containing `envelope` (canonical JSON bytes, `schemaVersion: 1`, `deliveryId`, `boardId`, `boardName`, `boardUrl` from `PUBLIC_BASE_URL`, `boardRevision`, `note`, `selectedIds`, optional `selectionBounds` with board bounds/pixel dimensions/padding, structured items/arrows, `comments`, `pngSha256`, `screenshotUrl`) and optional `screenshot` PNG binary (max 10 MB).
    - `json`: `application/json` sending the exact canonical `envelope` bytes (referencing the stored screenshot via `pngSha256` and `screenshotUrl`) for direct webhook triggers that consume JSON payloads.
  - Feedback creation accepts an optional `expectedRevision` and returns `409 Conflict` (`{ currentRevision }`) on mismatch without persisting or dispatching. Every request sends `X-Whiteboard-Delivery-Id` and is persisted in `feedback_deliveries` (`pending|delivered|failed`) before dispatch for visible UI status, startup recovery, and safe retries. Targets with a secret also receive `X-Whiteboard-Timestamp` (Unix seconds) and `X-Whiteboard-Signature: sha256=<hex>` (HMAC-SHA256 over `timestamp + "." + envelopeBytes`), with optional target-specific `signatureHeader` and `signaturePrefix` for a separate HMAC over the envelope bytes alone.
  - An optional `idempotencyKey` replays the board's existing receipt without sending another webhook, and `screenshotScope` selects `board`, `selection`, or `none`.
  - Each board keeps full payloads for its newest 50 completed deliveries and receipts for its newest 500 completed keys, dropping older envelopes and releasing their PNGs for garbage collection.

### 3.3 Externalized Assets, SQLite & Resource Bounds
- **Zero-Base64 rule:** SQLite board scenes and WebSocket frames (elements and comments) never contain Base64 image data. `packages/web` uploads binaries via streaming `POST /api/assets` (using Excalidraw's `generateIdForFile` barrier / confirmed upload before referencing `fileId`) and hydrates `BinaryFiles` via `GET /api/assets/:sha256` with `Cache-Control: private, max-age=31536000, immutable`.
- **Safe asset pipeline:** Stream to temp file → SHA-256 + magic-byte sniffing + header-only dimension parsing (no full RGBA decode in server) → MIME allowlist (`image/png`, `image/jpeg`, `image/webp`, `image/gif`; `image/svg+xml` stored unchanged with bounded validation and served strictly with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox` and `X-Content-Type-Options: nosniff`, never inlined) → `fsync` → atomic rename → commit `assets` & `board_assets` before element reference.
- **Hard limits & budgets:** Max asset upload `15 MB` / `40 MP`, max REST mutation body `16 MB`, max WS frame `2 MB`, slow-client WS send buffer `4 MB` / 64 frames (disconnect + snapshot reconnect), max in-memory scene cache `32 MB` (LRU), max queued mutation bytes `16 MB` with admission backpressure (`429`/`503`), max 2 concurrent import jobs. No server-side canvas/SVG renderer (`resvg`) and no in-process LLM SDK or image generator inside the server container.
- **Single-process lock, backup & GC:** Server startup acquires an exclusive SQLite lock on `DATA_DIR` before migrations and pending-delivery recovery, failing fast if another instance already owns the directory. Versioned SQL migrations (`schema_migrations`), `projects(id, parent_id, slug, name)` + `boards(id, project_id, slug, ...)` reserved from M1. Online backup suspends asset GC from before `VACUUM INTO` until all referenced blobs are copied and hash-verified. GC reachability includes active elements, tombstones, `board_snapshots`, `feedback_deliveries`, and an upload grace period.

### 3.4 Agent DSL, Comments, AI Workflow & Extensibility
- **Semantic Agent DSL:** Compact operations (`box`, `text`, `arrow`, `frame`, `image`, `update`, `delete`, plus one unified `raw` element path in `agentBatch`) validated by `shared` and compiled server-side inside the board transaction, paired with `get_board_summary`, filtered/paginated element reads, and post-edit **layout diagnostics** (overlap, broken bindings, text clipping). Agent-generated variants may record `customData.whiteboard.origin = deliveryId` for clean traceability and atomic discard.
- **Comments (`board_comments`):** Server-owned threads (`id`, `board_id`, `thread_id`, `anchor_type`, `anchor_element_id`, `anchor_x`, `anchor_y`, `author`, `body`, `resolved`, `created_at`) with live `comment:*` WS events, atomic orphan/un-orphan handling on element deletion/restore, REST + MCP verbs, and inclusion in feedback envelopes.
- **In-App AI Sidebar (KISS — zero LLM SDK in server):** Technically a dedicated unanchored board comment thread (`AI / Agent Chat`). Sending a prompt dispatches a standard **JSON webhook delivery** (with optional client screenshot `pngSha256`) to the operator's configured external agent runtime; the external agent edits the board live via REST/MCP and replies directly into the same comment thread. No LLM API keys or provider SDKs live in `whiteboard-server`. (Optional BYOK/OpenRouter workflows belong in external companion scripts outside the server.)
- **Optional future layers plugin (not in M3):** Frames, groups, element locks, and Excalidraw `index` ordering cover current needs. `customData.whiteboard.layerId` (`"default"`) stays preserved so an optional future layers feature can be added cleanly as a non-invasive plugin on top.

### 3.5 Standalone MIT `tldraw` Importer (`packages/importer-tldraw`)
- Zero `tldraw` dependencies. Public package supports official `.tldr` (v2) and `.tldraw` files strictly read-only, importing via the public server HTTP API.
- Multi-page → multi-board under one project, ProseMirror `richText` flattening, parent transform resolution (`frame`/`group`), arrow binding reconstruction, encoded `draw` path decoding (with fallback), `--dry-run`, `sourceId → targetId` idempotency map, and structured loss/mapping report.

## 4. Vertical Milestones & Exit Gates

1. **M1 — Vertical Slice in Production Container:** `shared`, `server`, minimal `web` Excalidraw roundtrip, `Dockerfile` (`512 MB` limit). *(Merged to `main`.)*
2. **M2 — Production Web App, Comments & Feedback:** Project/board sidebar, `board_comments` panel with anchored threads + live `comment:*` WS events, "Send to Agent" drawer (client PNG + `multipart`/`json` HMAC dispatch + UI delivery status & retry), client-side Mermaid import. *(Merged to `main`.)*
3. **M3 — Agent Ecosystem, KISS AI Sidebar & Importer:**
   - **M3a:** Unified `agentBatch` raw path, semantic `update` + `get_board_summary` + filtered reads + layout diagnostics, `selectionBounds` + `customData.whiteboard.origin` in feedback envelope, Streamable HTTP MCP in `server`, and `packages/cli` (CLI + `mcp --stdio` subcommand). End-to-end gate: external agent reads selection → downloads private asset → uploads result asset → places element via idempotent batch (retry creates no duplicate).
   - **M3b:** KISS In-App AI Sidebar (unanchored comment thread → JSON webhook delivery with manual retry → live agent replies via comment MCP verbs; zero LLM keys in server).
   - **M3c:** Public `packages/importer-tldraw` for official `.tldr`/`.tldraw` files (MIT, zero `tldraw` deps, via public HTTP API).
4. **M4 — Release Hardening & Deployment:** Storage/perf hardening (`board_commands` retention, `commit()` cache profile, tombstone asset GC clarity), security/CSP/license audit, `docs/DEPLOYMENT.md`, final RAM benchmark & release review.
5. **M5 — Reversible Sketch Transformations & Moodboard Reference Sets:** Side-by-side reversible sketch variants tagged with `customData.whiteboard.origin = deliveryId` (with atomic discard via `delete` + `expectedVersion`) and Moodboard Reference Frames (`customData.whiteboard.ref`) with a read endpoint + optional style-tag field in webhook dispatch. *(Cross-project style libraries and image generation pipelines remain external services invoked by the agent.)*
