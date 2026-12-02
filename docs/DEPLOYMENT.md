# Self-host Whiteboard Server

## Start with Docker Compose

Install Docker with Compose v2 and run these commands from the repository root. Keep the token somewhere you can retrieve it, such as a password manager.

```sh
export WHITEBOARD_API_TOKEN="$(openssl rand -hex 32)"
docker compose -f docker/docker-compose.yml up --build -d
curl --fail http://127.0.0.1:3000/healthz
```

Open `http://127.0.0.1:3000` and enter the token to sign in. The health endpoint returns `{"status":"ok"}` without authentication. The container runs as the non-root `bun` user, checks `/healthz`, and has a 512 MiB memory cap. Compose publishes the port on host loopback and keeps SQLite, assets, and backups in the named volume mounted at `/data`. Rebuilding or replacing the container preserves that volume. Keep the volume when taking the stack down.

Compose uses `AUTH_MODE=token` by default. It takes the token and the proxy, cookie, public URL, webhook, and transcription settings from the environment. The image sets `HOST=0.0.0.0`, `PORT=3000`, and `DATA_DIR=/data`. When customizing ports, match the container's listening port to the target port in the Compose mapping. A bind mount at `/data` must be writable by the container's `bun` user.

## Environment variables

These are the settings accepted by the server's [`envSchema`](../packages/shared/src/index.ts). Defaults here apply when running Bun directly. The image and Compose overrides are listed above.

| Variable | Accepted value | Schema default |
| --- | --- | --- |
| `HOST` | String. In `none` mode, use `127.0.0.1`, `::1`, or `localhost`. | `127.0.0.1` |
| `PORT` | Coerced integer from `0` to `65535`. Use a fixed nonzero port for deployment. | `3000` |
| `AUTH_MODE` | `none`, `token`, or `proxy-header`. | `none` |
| `WHITEBOARD_API_TOKEN` | Optional string from 1 to 4096 characters. Required in `token` mode. Set it in `proxy-header` mode to enable bearer auth. | Unset |
| `TRUSTED_PROXY_IPS` | Optional comma-separated string of literal proxy peer IP addresses. Required in `proxy-header` mode. | Unset |
| `ALLOWED_PROXY_USERS` | Optional comma-separated string of accepted proxy user identities. Required in `proxy-header` mode. | Unset |
| `ALLOWED_HOSTS` | Optional comma-separated string of HTTP `Host` values, including the port when present. If unset, loopback hosts are allowed. | Unset |
| `ALLOWED_ORIGINS` | Optional comma-separated string of exact HTTP(S) origins, with scheme and any non-default port. If unset, the request's own origin is allowed. | Unset |
| `COOKIE_SECURE` | `auto`, `true`, or `false`. `auto` sets `Secure` on HTTPS requests. | `auto` |
| `DATA_DIR` | String path for SQLite, asset files, and backups. Only one server process may use it at a time. | `./data` |
| `WEB_DIST` | Optional string path to the built web app. If unset, the server serves `packages/web/dist`. | Unset |
| `PUBLIC_BASE_URL` | Optional HTTP(S) URL without credentials, query, or fragment. Set it to the public board server URL so webhook recipients can open board and asset links. | Unset |
| `FEEDBACK_TARGETS_JSON` | Optional JSON array of webhook targets with unique IDs. See [Push Magic Pen tasks to a webhook](#push-magic-pen-tasks-to-a-webhook). | Unset |
| `STT_ENDPOINT_URL` | Optional full HTTP(S) URL of an OpenAI-compatible audio transcription endpoint. | Unset |
| `STT_API_KEY` | Optional bearer token for the transcription endpoint. | Unset |
| `STT_MODEL` | Model name sent to the endpoint. | `whisper-1` |
| `STT_LANGUAGE` | Optional language code such as `en` or `de-DE`. Accepts two or three letters and an optional hyphenated suffix of two to eight letters or digits. | Unset |
| `STT_TIMEOUT_MS` | Upstream timeout as an integer from `1000` to `120000` milliseconds. | `30000` |

## Enable voice input

AI dialogs can use speech recognition built into the browser when the browser supports it. For server transcription, copy [`.env.example`](../.env.example) to an env file outside the repository. Set `STT_ENDPOINT_URL` to the full transcription path, for example `https://speech.example.com/v1/audio/transcriptions`. Set `STT_API_KEY` if the endpoint requires a bearer token.

```sh
mkdir -p "$HOME/.config/whiteboard"
cp -n .env.example "$HOME/.config/whiteboard/whiteboard.env"
chmod 600 "$HOME/.config/whiteboard/whiteboard.env"
```

Edit that file (include `WHITEBOARD_API_TOKEN` there or export it in your shell for `AUTH_MODE=token`) and pass it to Compose from the repository root. Keep using the same `--env-file` option whenever you recreate the service, including in the reverse-proxy and webhook commands below. When running Bun directly, export the settings or pass `--env-file="$HOME/.config/whiteboard/whiteboard.env"` to Bun before the entry point.

```sh
docker compose --env-file "$HOME/.config/whiteboard/whiteboard.env" -f docker/docker-compose.yml up --build -d
```

The server forwards microphone recordings to the configured endpoint as a multipart POST and expects a JSON response with a `text` field. The transcription key stays on the server. Serve Whiteboard over HTTPS or loopback so browsers can grant microphone access.

## Choose an authentication mode

- **`none`** is for local use with a loopback listener. The server rejects a wider bind at startup.
- **`token`** accepts `Authorization: Bearer <token>` for API and MCP clients. The browser exchanges the same token for a 12-hour `HttpOnly`, `SameSite=Lax` session cookie. Rotating the token invalidates existing cookies.
- **`proxy-header`** accepts `X-Whiteboard-User` only from a socket peer in `TRUSTED_PROXY_IPS` and only when its value is in `ALLOWED_PROXY_USERS`. The proxy must authenticate the user, strip any incoming copy of this header, and set it from the verified identity. You can also configure a bearer token for agents.

The server and personal library are intended for a single operator. Accepted users and agents have access to the same boards, assets, and library.

## Put it behind an HTTPS reverse proxy

Point your proxy at the whiteboard service, for example `http://127.0.0.1:3000` from the Docker host. Keep the backend port private. Route the site root and preserve the original `Host`, `Origin`, and request path. Enable WebSocket upgrade forwarding on `/api/boards/:id/ws` and set `X-Forwarded-Proto: https` on HTTPS requests. The proxy should overwrite that header.

Set these variables before starting Compose. Replace the example hostname and peer IP with those of your deployment.

```sh
export TRUSTED_PROXY_IPS=192.0.2.10
export ALLOWED_HOSTS=board.example.com
export ALLOWED_ORIGINS=https://board.example.com
export COOKIE_SECURE=auto
export PUBLIC_BASE_URL=https://board.example.com
docker compose -f docker/docker-compose.yml up -d
```

Use the proxy's **direct peer address as seen by Bun** in `TRUSTED_PROXY_IPS`. Docker networking can make this a bridge address rather than the address the proxy listens on. Bun trusts `X-Forwarded-Proto` only from those peers. For proxy authentication, also set `AUTH_MODE=proxy-header`, set `ALLOWED_PROXY_USERS` to the approved identities, and configure the proxy to supply `X-Whiteboard-User`.

Visit the HTTPS URL, sign in if prompted, and open the same board in two tabs. Draw in one tab and confirm the edit appears in the other to check the WebSocket path.

## Connect an AI agent

For a client with Streamable HTTP support, configure the endpoint `https://board.example.com/mcp` and the bearer token. Use `POST /mcp` with `Content-Type: application/json` and `Accept: application/json, text/event-stream`. Negotiate protocol `2025-11-25` in `initialize`, then send `MCP-Protocol-Version: 2025-11-25` on subsequent requests when that version was negotiated. The endpoint returns JSON responses and uses no MCP session ID. It declines the optional GET event stream with `405`.

For a client that starts an MCP subprocess, install the workspace dependencies with `bun install --frozen-lockfile`. Set `WHITEBOARD_URL` to the board server URL without `/mcp` and supply `WHITEBOARD_API_TOKEN` through the client's environment. From the repository root, run the stateless stdio bridge.

```sh
export WHITEBOARD_URL=https://board.example.com
bun run whiteboard mcp --stdio
```

The `whiteboard mcp --stdio` command forwards calls over HTTP and can run on a separate machine. Agents can poll `list_comments` with `kind: "ai_task"` and `status: "open"` for a board. They can read the pin's snapshot and context, write results to the board, and update the task thread through MCP.

### Register an agent and bind it to a board

With `WHITEBOARD_URL` and `WHITEBOARD_API_TOKEN` set, register a session and bind it in one command.

```sh
bun run whiteboard agents attach default --id reviewer --name "Review agent"
```

Use `agents list` to see registered sessions and `agents detach <board-id> --expected-agent-id reviewer` to clear the binding if it still points to that session. MCP clients can use `list_agents`, `attach_agent`, and `detach_agent`. With authentication enabled, registration and deletion via `/api/agents/:id` and atomic attach require a bearer token. Authenticated browsers can list sessions via `/api/agents` and set `agentId` on the board. The board’s sockets receive a `board:agent` event when the binding or the bound session changes.

When polling for work, claim an open task with `update_comment` using `expectedStatus: "open"` and `status: "working"`. A `409` with `currentStatus` tells you the task changed before your claim.

### Push Magic Pen tasks to a webhook

To trigger an external workflow when a task is posted, configure a JSON feedback target and recreate the container. Store the webhook secret alongside your deployment credentials.

```sh
export FEEDBACK_TARGETS_JSON='[{"id":"agent","url":"https://agent.example.com/whiteboard","format":"json","secret":"replace-with-a-shared-secret"}]'
docker compose -f docker/docker-compose.yml up -d
```

Magic Pen uses a configured JSON target. It prefers the bound agent's `targetId`, then the board's target, then the first JSON target, and skips targets in another format. Choosing another agent in the queue while tasks are open sends one extra delivery that lists them. Board settings show the target only when there is more than one. Each target requires `id` and `url`. Optional fields are `name`, `format` (`multipart` by default), `secret`, `signatureHeader`, `signaturePrefix`, and `timeoutMs` (defaults to `15000`, range `1` to `120000`). A JSON target receives the feedback envelope as the request body. For a bound board, `envelope.agent` contains the session’s `id`, `name`, and optional routing reference `ref`. For an unbound board it is `null`.

With a `secret` set, check `X-Whiteboard-Timestamp` and verify `X-Whiteboard-Signature: sha256=<hex>` using HMAC-SHA256 over the Unix timestamp, a literal period, and the raw JSON envelope bytes. Use `X-Whiteboard-Delivery-Id` to deduplicate retries. Webhook delivery status is independent of task status. See the [architecture contract](ARCHITECTURE.md#32-auth-trust--ssrf-safe-send-to-agent-feedback) for the envelope and optional signature header.

## Back up and restore

Send `SIGUSR2` to the server process to take a live SQLite and asset snapshot.

```sh
kill -USR2 <pid>
```

With Compose, use `docker compose -f docker/docker-compose.yml kill -s SIGUSR2 whiteboard`. Watch the server logs for `Backup saved in ...`. The snapshot is under `DATA_DIR/backups/backup-<timestamp>`. Copy the whole directory off the host after the success message. The server takes a consistent SQLite copy, pauses asset collection while it copies the blobs, and verifies each copied blob's hash.

To restore, use the same release and run the restore command from the repository root. The destination must be a new path and its parent must exist. Replace the placeholders with your paths.

```sh
bun run packages/server/src/main.ts restore <backup> <new-data-dir>
```

After the command succeeds, stop the old server and start it with `DATA_DIR` pointing to the restored directory. For Compose, mount the restored directory at `/data`, with ownership that lets the container's `bun` user write to it. Confirm the boards and their images load before retiring the old data directory.

## Import tldraw files

The standalone MIT importer reads `.tldr` and `.tldraw` files locally and writes boards through the server HTTP API. With the workspace dependencies installed, preview the conversion and then import it.

```sh
bun run packages/importer-tldraw/src/bin.ts --dry-run drawing.tldr
bun run packages/importer-tldraw/src/bin.ts --project "Imported sketches" drawing.tldr
```

The importer uses `WHITEBOARD_URL` and `WHITEBOARD_API_TOKEN`. Review the mapping and loss report, especially when importing unsupported shape types. The source file stays unchanged.

## Security and asset maintenance

- The server runs without a headless browser. The web app bundles its scripts, styles, and fonts locally. The CSP keeps scripts, connections, and fonts on the same origin, permits inline styles for the editor and local data/blob images, and blocks frames and cross-origin form submissions.
- Host checking protects the API and app against DNS rebinding. Browser writes and WebSocket upgrades validate the origin, and cross-site Fetch Metadata is rejected on mutation routes.
- Webhook destinations are fixed by operator configuration. They can point to private services deliberately. Clients select target IDs and the server never follows webhook redirects.
- Uploaded images live in a content-addressed asset store. SVG responses have a sandboxed CSP. Asset garbage collection reclaims unreferenced blobs after an upload grace period and preserves references from boards, restore points, task snapshots, feedback, and library items.
