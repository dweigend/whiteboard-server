import { Database, SQLiteError } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export const databaseName = "whiteboard.sqlite";
export const assetDirectory = "assets";

export const browserReceiptLimit = 200;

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
  `
  ALTER TABLE projects ADD COLUMN description TEXT NOT NULL DEFAULT '';
  ALTER TABLE projects ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE projects ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX project_root_slug ON projects(slug) WHERE parent_id IS NULL;
  CREATE UNIQUE INDEX project_child_slug ON projects(parent_id, slug) WHERE parent_id IS NOT NULL;
  CREATE INDEX boards_project ON boards(project_id);
  ALTER TABLE boards ADD COLUMN description TEXT NOT NULL DEFAULT '';
  ALTER TABLE boards ADD COLUMN feedback_target_id TEXT;
  ALTER TABLE boards ADD COLUMN archived_at INTEGER;
  ALTER TABLE boards ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE boards ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
  UPDATE projects SET created_at = unixepoch() * 1000, updated_at = unixepoch() * 1000;
  UPDATE boards SET created_at = unixepoch() * 1000, updated_at = unixepoch() * 1000;

  CREATE TABLE board_comments (
    id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL, anchor_type TEXT NOT NULL CHECK (anchor_type IN ('board', 'element', 'point')),
    anchor_element_id TEXT, anchor_x REAL, anchor_y REAL,
    orphaned INTEGER NOT NULL DEFAULT 0 CHECK (orphaned IN (0, 1)),
    author TEXT NOT NULL, body TEXT NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX board_comment_threads ON board_comments(board_id, thread_id);
  CREATE INDEX board_comment_anchors ON board_comments(board_id, anchor_element_id) WHERE orphaned = 0;

  CREATE TABLE feedback_deliveries (
    id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE, target_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
    attempts INTEGER NOT NULL, http_status INTEGER, last_error TEXT,
    envelope_json TEXT NOT NULL, screenshot_sha256 TEXT REFERENCES assets(sha256),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX board_feedback_history ON feedback_deliveries(board_id, created_at DESC);
  CREATE INDEX feedback_screenshots ON feedback_deliveries(screenshot_sha256);
  `,
  `
  DELETE FROM board_commands WHERE rowid IN (
    SELECT receipt_rowid FROM (
      SELECT rowid AS receipt_rowid, row_number() OVER (PARTITION BY board_id ORDER BY rowid DESC) AS position
      FROM board_commands WHERE channel = 'browser'
    ) WHERE position > ${browserReceiptLimit}
  );
  `,
  `
  ALTER TABLE feedback_deliveries ADD COLUMN idempotency_key TEXT;
  CREATE UNIQUE INDEX feedback_idempotency ON feedback_deliveries(board_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
  `,
  `
  CREATE TABLE library_items (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
    elements_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE library_asset_refs (
    library_item_id TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL REFERENCES assets(sha256), PRIMARY KEY (library_item_id, sha256)
  );
  CREATE INDEX library_asset_reachability ON library_asset_refs(sha256);
  `,
  (db: Database) => {
    const columns = new Set(
      db
        .query<{ name: string }, []>("PRAGMA table_info(board_comments)")
        .all()
        .map(({ name }) => name),
    );
    if (!columns.has("kind")) {
      db.exec(
        "ALTER TABLE board_comments ADD COLUMN kind TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('note', 'ai_task'))",
      );
    }
    if (!columns.has("status")) {
      db.exec(
        "ALTER TABLE board_comments ADD COLUMN status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'working', 'done', 'failed'))",
      );
    }
    if (!columns.has("snapshot_sha256")) {
      db.exec(
        "ALTER TABLE board_comments ADD COLUMN snapshot_sha256 TEXT REFERENCES assets(sha256)",
      );
    }
    if (!columns.has("resolved_at")) {
      db.exec("ALTER TABLE board_comments ADD COLUMN resolved_at INTEGER");
    }
    db.exec(`
      UPDATE board_comments SET status = 'done', resolved = 1,
        resolved_at = coalesce(resolved_at, updated_at)
      WHERE resolved_at IS NOT NULL OR resolved = 1 OR status = 'done';
      CREATE INDEX IF NOT EXISTS board_comment_snapshots ON board_comments(snapshot_sha256)
        WHERE snapshot_sha256 IS NOT NULL;
    `);
  },
  `
  ALTER TABLE board_comments ADD COLUMN idempotency_key TEXT;
  CREATE UNIQUE INDEX board_comment_idempotency ON board_comments(board_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
  `,
  `
  CREATE TABLE agents (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, group_name TEXT, kind TEXT, link TEXT, ref TEXT,
    target_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  ALTER TABLE boards ADD COLUMN agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL;
  CREATE INDEX boards_agent ON boards(agent_id) WHERE agent_id IS NOT NULL;
  `,
];

export function lockDataDirectory(directory: string) {
  mkdirSync(directory, { recursive: true });
  const lock = new Database(join(directory, ".server-lock.sqlite"));
  try {
    // SQLite holds the OS lock until close, including automatic release on process exit.
    lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    if (error instanceof SQLiteError && error.code === "SQLITE_BUSY") {
      throw new Error(`DATA_DIR is already in use: ${directory}`, { cause: error });
    }
    throw error;
  }
}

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
    for (const [index, migrate] of migrations.entries()) {
      if (applied.some(({ version }) => version === index + 1)) continue;
      if (typeof migrate === "string") db.exec(migrate);
      else migrate(db);
      db.run("INSERT INTO schema_migrations VALUES (?)", [index + 1]);
    }
  })();
  return db;
}
