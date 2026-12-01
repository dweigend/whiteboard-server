# Contributing to whiteboard-server

Thank you for your interest in contributing!

## Development Setup

```bash
bun install
bun run verify
```

## Guidelines

1. **Branching:** Create a focused branch from `main` (`feat/<topic>`, `fix/<topic>`, `docs/<topic>`). Pull requests are squash-merged into `main`.
2. **Commits:** Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`).
3. **Architecture:** Respect the strict package boundaries documented in [AGENTS.md](AGENTS.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
4. **Verification:** `bun run verify` (Biome lint/format, TypeScript typecheck, unit/integration tests, license allowlist check, and hygiene check) must exit `0`.
5. **Licensing:** All contributions are licensed under the [MIT License](LICENSE). Do not introduce non-permissive or source-available dependencies.
