FROM oven/bun:1-slim AS build
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/shared/package.json packages/shared/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/web/package.json packages/web/package.json
RUN bun install --frozen-lockfile
COPY packages/shared/src packages/shared/src
COPY packages/web/index.html packages/web/vite.config.ts packages/web/
COPY packages/web/src packages/web/src
COPY tsconfig.json ./
RUN bun run --cwd packages/web build

FROM oven/bun:1-slim AS server-deps
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/shared/package.json packages/shared/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/web/package.json packages/web/package.json
RUN bun install --frozen-lockfile --production --filter @whiteboard/server --filter @whiteboard/shared

FROM oven/bun:1-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 AUTH_MODE=token DATA_DIR=/data
RUN mkdir /data && chown bun:bun /data
COPY --from=server-deps /app/node_modules ./node_modules
COPY --from=server-deps /app/packages/server ./packages/server
COPY --from=server-deps /app/packages/shared ./packages/shared
COPY packages/server/src packages/server/src
COPY packages/shared/src packages/shared/src
COPY --from=build /app/packages/web/dist ./packages/web/dist
COPY LICENSE THIRD_PARTY_NOTICES ./
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD ["bun", "-e", "const response = await fetch('http://127.0.0.1:3000/healthz'); process.exit(response.ok ? 0 : 1)"]
CMD ["bun", "packages/server/src/main.ts"]
