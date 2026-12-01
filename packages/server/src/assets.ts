import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { cp, mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ASSET_LIMIT, type AssetMetadata, FEEDBACK_PNG_LIMIT, sha256 } from "@whiteboard/shared";
import { assetDirectory, databaseName } from "./database";
import { HttpError } from "./errors";
import { HEADER_LIMIT, sniffImage } from "./image-header";

const uploadGrace = 60 * 60 * 1000;

async function verifyBlob(path: string, asset: Pick<AssetMetadata, "size" | "sha256">) {
  const blob = Bun.file(path);
  if (!(await blob.exists()) || blob.size !== asset.size)
    throw new Error(`Missing or truncated blob ${asset.sha256}`);
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of blob.stream()) hash.update(chunk);
  if (hash.digest("hex") !== asset.sha256) throw new Error(`Blob hash differs for ${asset.sha256}`);
}

function syncDirectory(directory: string) {
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function copyDatabaseAssets(database: string, from: string, to: string) {
  await mkdir(to);
  const db = new Database(database, { readonly: true });
  try {
    const integrity = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    if (integrity?.integrity_check !== "ok")
      throw new Error("Backup SQLite integrity check failed");
    for (const asset of db
      .query<Pick<AssetMetadata, "size" | "sha256">, []>("SELECT size, sha256 FROM assets")
      .iterate()) {
      const hash = sha256.parse(asset.sha256);
      const path = join(to, hash);
      await cp(join(from, hash), path, { force: false, errorOnExist: true });
      await verifyBlob(path, asset);
      const file = await open(path, "r");
      try {
        await file.sync();
      } finally {
        await file.close();
      }
    }
  } finally {
    db.close();
  }
  syncDirectory(to);
}

async function stageBackup(destination: string, populate: (stage: string) => Promise<void>) {
  const path = resolve(destination);
  if (existsSync(path)) throw new Error("Destination already exists");
  const stage = await mkdtemp(join(dirname(path), ".whiteboard-"));
  try {
    await populate(stage);
    const database = await open(join(stage, databaseName), "r");
    try {
      await database.sync();
    } finally {
      await database.close();
    }
    syncDirectory(stage);
    await rename(stage, path);
    syncDirectory(dirname(path));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export class Assets {
  private paused = 0;
  private blobs: string;
  private temp: string;

  constructor(
    private readonly db: Database,
    directory: string,
  ) {
    this.blobs = join(directory, assetDirectory);
    this.temp = join(directory, ".uploads");
    mkdirSync(this.temp, { recursive: true });
  }

  get(hash: string) {
    const asset = this.db
      .query<AssetMetadata, [string]>(
        "SELECT sha256, mime, size, width, height FROM assets WHERE sha256 = ?",
      )
      .get(hash);
    if (!asset) throw new HttpError(404, "Asset not found");
    return { asset, file: Bun.file(join(this.blobs, hash)) };
  }

  screenshot(hash: string) {
    const result = this.get(hash);
    if (result.asset.mime !== "image/png") throw new HttpError(400, "Screenshot must be a PNG");
    if (result.asset.size > FEEDBACK_PNG_LIMIT)
      throw new HttpError(413, "Screenshot exceeds 10 MiB");
    return result;
  }

  async upload(
    stream: ReadableStream<Uint8Array> | null,
    length?: number,
    pngOnly = false,
  ): Promise<AssetMetadata> {
    const limit = pngOnly ? FEEDBACK_PNG_LIMIT : ASSET_LIMIT;
    const tooLarge = () =>
      new HttpError(413, pngOnly ? "Screenshot exceeds 10 MiB" : "Asset exceeds 15 MiB");
    if (length !== undefined && length > limit) throw tooLarge();
    if (!stream) throw new HttpError(400, "Image body required");
    const path = join(this.temp, crypto.randomUUID());
    const file = await open(path, "wx", 0o600);
    const hash = new Bun.CryptoHasher("sha256");
    const header = Buffer.allocUnsafe(HEADER_LIMIT);
    let used = 0;
    let size = 0;
    const reader = stream.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw tooLarge();
        const prefix = value.subarray(0, HEADER_LIMIT - used);
        header.set(prefix, used);
        used += prefix.byteLength;
        hash.update(value);
        for (let offset = 0; offset < value.byteLength; ) {
          const { bytesWritten } = await file.write(value, offset, value.byteLength - offset);
          offset += bytesWritten;
        }
      }
      const metadata = sniffImage(header.subarray(0, used), size);
      if (pngOnly && metadata.mime !== "image/png")
        throw new HttpError(400, "Screenshot must be a PNG");
      const asset = { ...metadata, size, sha256: hash.digest("hex") };
      await file.sync();
      const destination = join(this.blobs, asset.sha256);
      // A repeated upload replaces identical bytes and renews the grace period.
      renameSync(path, destination);
      syncDirectory(this.blobs);
      this.db.run(
        `INSERT INTO assets VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(sha256) DO UPDATE SET uploaded_at=excluded.uploaded_at`,
        [asset.sha256, asset.mime, size, asset.width, asset.height, Date.now()],
      );
      return asset;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      await file.close();
      await rm(path, { force: true });
    }
  }

  collect(now = Date.now()) {
    if (this.paused) return 0;
    // Keep deleted image bytes available for browser undo during the grace period.
    this.db.run(
      `DELETE FROM board_assets AS link WHERE kind = 'tombstone'
        AND NOT EXISTS (
          SELECT 1 FROM board_tombstones AS tombstone
          WHERE tombstone.board_id = link.board_id AND tombstone.id = link.owner_id
            AND tombstone.deletedAt >= ?
        )`,
      [now - uploadGrace],
    );
    const expired = this.db
      .query<{ sha256: string }, [number]>(`SELECT sha256 FROM assets a
      WHERE uploaded_at < ?
      AND NOT EXISTS (SELECT 1 FROM board_assets b WHERE b.sha256 = a.sha256)
      AND NOT EXISTS (SELECT 1 FROM library_asset_refs l WHERE l.sha256 = a.sha256)
      AND NOT EXISTS (SELECT 1 FROM board_comments c WHERE c.snapshot_sha256 = a.sha256)
      AND NOT EXISTS (SELECT 1 FROM feedback_deliveries d WHERE d.screenshot_sha256 = a.sha256)`)
      .all(now - uploadGrace);
    for (const { sha256 } of expired) {
      this.db.run("DELETE FROM assets WHERE sha256 = ?", [sha256]);
      const blob = join(this.blobs, sha256);
      if (existsSync(blob)) unlinkSync(blob);
    }
    return expired.length;
  }

  async backup(destination: string) {
    this.paused++;
    try {
      await stageBackup(destination, async (stage) => {
        const database = join(stage, databaseName);
        this.db.run("VACUUM INTO ?", [database]);
        await copyDatabaseAssets(database, this.blobs, join(stage, assetDirectory));
      });
    } finally {
      this.paused--;
    }
  }
}

export async function restoreBackup(source: string, destination: string) {
  await stageBackup(destination, async (stage) => {
    const database = join(stage, databaseName);
    await cp(join(source, databaseName), database, { force: false, errorOnExist: true });
    await copyDatabaseAssets(database, join(source, assetDirectory), join(stage, assetDirectory));
  });
}
