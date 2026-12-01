import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export const databaseName = "whiteboard.sqlite";
export const assetDirectory = "assets";

const migrations = [
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, parent_id TEXT REFERENCES projects(id), slug TEXT NOT NULL, name TEXT NOT NULL
  );
  INSERT INTO projects VALUES ('default', NULL, 'default', 'Default');
  CREATE TABLE boards (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE board_elements (
    board_id TEXT NOT NULL REFERENCES boards(id), id TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (board_id, id)
  );
  CREATE TABLE board_tombstones (
    board_id TEXT NOT NULL REFERENCES boards(id), id TEXT NOT NULL, version INTEGER NOT NULL,
    versionNonce INTEGER NOT NULL, deletedAt INTEGER NOT NULL, PRIMARY KEY (board_id, id)
  );
  CREATE TABLE board_snapshots (
    id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES boards(id), revision INTEGER NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE INDEX board_snapshot_revisions ON board_snapshots(board_id, revision DESC);
  CREATE TABLE board_layers (
    board_id TEXT NOT NULL REFERENCES boards(id), id TEXT NOT NULL, name TEXT NOT NULL,
    PRIMARY KEY (board_id, id)
  );
  CREATE TABLE assets (
    sha256 TEXT PRIMARY KEY, mime TEXT NOT NULL, size INTEGER NOT NULL,
    width INTEGER NOT NULL, height INTEGER NOT NULL, uploaded_at INTEGER NOT NULL
  );
  CREATE TABLE board_assets (
    board_id TEXT NOT NULL REFERENCES boards(id), kind TEXT NOT NULL, owner_id TEXT NOT NULL,
    sha256 TEXT NOT NULL REFERENCES assets(sha256), PRIMARY KEY (board_id, kind, owner_id, sha256)
  );
  CREATE INDEX asset_reachability ON board_assets(sha256);
  CREATE TABLE board_commands (
    board_id TEXT NOT NULL REFERENCES boards(id), channel TEXT NOT NULL, command_id TEXT NOT NULL,
    digest TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY (board_id, channel, command_id)
  );
  `,
  `
  ALTER TABLE board_tombstones ADD COLUMN deleted_revision INTEGER NOT NULL DEFAULT 0;
  UPDATE board_tombstones SET deleted_revision = (
    SELECT revision FROM boards WHERE boards.id = board_tombstones.board_id
  );
  `,
];

export function openDatabase(directory: string) {
  mkdirSync(join(directory, assetDirectory), { recursive: true });
  const db = new Database(join(directory, databaseName), { strict: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON");
  db.transaction(() => {
    db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)");
    const applied = db
      .query<{ version: number }, []>("SELECT version FROM schema_migrations")
      .all();
    if (applied.some(({ version }) => version > migrations.length)) {
      throw new Error("Database schema is newer than this server");
    }
    for (const [index, sql] of migrations.entries()) {
      if (applied.some(({ version }) => version === index + 1)) continue;
      db.exec(sql);
      db.run("INSERT INTO schema_migrations VALUES (?)", [index + 1]);
    }
  })();
  return db;
}
