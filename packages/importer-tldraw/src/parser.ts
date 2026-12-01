import { createHash } from "node:crypto";
import { crc32, inflateRawSync } from "node:zlib";
import { ASSET_LIMIT } from "@whiteboard/shared";
import { z } from "zod";

const sourceId = z.string().min(1);
const record = z.object({
  id: sourceId,
  typeName: sourceId,
  type: z.string().optional(),
  name: z.string().optional(),
  index: z.string().optional(),
  parentId: sourceId.optional(),
  fromId: sourceId.optional(),
  toId: sourceId.optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  rotation: z.number().finite().optional(),
  opacity: z.number().finite().optional(),
  isLocked: z.boolean().optional(),
  props: z.record(z.unknown()).default({}),
});

const document = z.object({
  tldrawFileFormatVersion: z.literal(1, {
    errorMap: () => ({ message: "Unsupported tldraw file format version (expected 1)" }),
  }),
  schema: z.object({
    schemaVersion: z.literal(2, {
      errorMap: () => ({ message: "Unsupported tldraw schema version (expected 2)" }),
    }),
  }),
  records: z
    .array(record)
    .refine(
      (records) => new Set(records.map(({ id }) => id)).size === records.length,
      "Duplicate source record ID",
    ),
});

export type SourceRecord = z.output<typeof record>;
export type AssetReader = (
  name: string,
) => Uint8Array | undefined | Promise<Uint8Array | undefined>;
export type ParsedDocument = {
  sourceId: string;
  records: SourceRecord[];
  readAsset?: AssetReader;
};

export function hash(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function parseDocument(
  input: unknown,
  options: { sourceId?: string; readAsset?: AssetReader } = {},
): ParsedDocument {
  const { records } = document.parse(input);
  if (!records.some(({ typeName }) => typeName === "page")) {
    throw new Error("Document has no pages");
  }
  return {
    sourceId: options.sourceId ?? hash(JSON.stringify(input)),
    records,
    readAsset: options.readAsset,
  };
}

const maxDocumentBytes = 128 * 1024 * 1024;
const defaultMaxZipDecompressedBytes = 256 * 1024 * 1024;

export class ZipDecompressionLimitError extends Error {
  constructor(name: string, limit: number) {
    super(`ZIP exceeds cumulative decompression limit of ${limit} bytes while reading: ${name}`);
  }
}

export function isZipMemberPath(path: string) {
  return (
    !!path &&
    !path.includes(":") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    !path.split("/").some((part) => !part || part === "." || part === "..")
  );
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

type ZipEntry = {
  offset: number;
  size: number;
  compressed: number;
  method: number;
  flags: number;
  checksum: number;
  content?: Uint8Array;
};

function zipReader(bytes: Buffer, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new Error("ZIP decompression limit must be a non-negative safe integer");
  }
  let remaining = limit;

  // ZIP32: the end record may have up to 65535 bytes of comment.
  let end = bytes.length - 22;
  const earliest = Math.max(0, end - 65535);
  while (
    end >= earliest &&
    (bytes.readUInt32LE(end) !== 0x06054b50 ||
      end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length)
  ) {
    end--;
  }
  if (end < earliest) throw new Error("Missing ZIP central directory");
  const count = bytes.readUInt16LE(end + 10);
  const start = bytes.readUInt32LE(end + 16);
  if (
    bytes.readUInt32LE(end + 4) !== 0 ||
    count === 65535 ||
    bytes.readUInt16LE(end + 8) !== count ||
    start + bytes.readUInt32LE(end + 12) !== end
  ) {
    throw new Error("Unsupported ZIP directory (split archive or ZIP64)");
  }

  const entries = new Map<string, ZipEntry>();
  let cursor = start;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid ZIP directory entry");
    }
    const nameEnd = cursor + 46 + bytes.readUInt16LE(cursor + 28);
    const next = nameEnd + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
    if (next > end || bytes.readUInt16LE(cursor + 34) !== 0)
      throw new Error("Invalid ZIP entry bounds");
    const name = utf8.decode(bytes.subarray(cursor + 46, nameEnd));
    if (!isZipMemberPath(name.replace(/\/$/, ""))) {
      throw new Error(`Invalid ZIP entry path: ${name}`);
    }
    if (entries.has(name)) throw new Error(`Duplicate ZIP entry: ${name}`);
    entries.set(name, {
      offset: bytes.readUInt32LE(cursor + 42),
      size: bytes.readUInt32LE(cursor + 24),
      compressed: bytes.readUInt32LE(cursor + 20),
      method: bytes.readUInt16LE(cursor + 10),
      flags: bytes.readUInt16LE(cursor + 8),
      checksum: bytes.readUInt32LE(cursor + 16),
    });
    cursor = next;
  }
  if (cursor !== end) throw new Error("ZIP directory length mismatch");

  return (name: string, entryLimit: number) => {
    const entry = entries.get(name);
    if (!entry) return undefined;
    const { offset, size, compressed, method, flags, checksum } = entry;
    if (size > entryLimit) throw new Error(`ZIP entry exceeds size limit: ${name}`);
    if (entry.content) return entry.content;
    if (flags & 1 || (method !== 0 && method !== 8))
      throw new Error(`Unsupported ZIP compression or encryption: ${name}`);
    if (offset + 30 > start || bytes.readUInt32LE(offset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header: ${name}`);
    }
    const localNameEnd = offset + 30 + bytes.readUInt16LE(offset + 26);
    const body = localNameEnd + bytes.readUInt16LE(offset + 28);
    if (
      body + compressed > start ||
      bytes.readUInt16LE(offset + 8) !== method ||
      bytes.readUInt16LE(offset + 6) !== flags ||
      utf8.decode(bytes.subarray(offset + 30, localNameEnd)) !== name
    ) {
      throw new Error(`Invalid ZIP entry data: ${name}`);
    }
    const payload = bytes.subarray(body, body + compressed);
    // Reserve before inflating so corrupt members also consume their share.
    const reserved = method === 8 ? Math.max(1, size) : size;
    if (reserved > remaining) throw new ZipDecompressionLimitError(name, limit);
    remaining -= reserved;
    const result = method === 0 ? payload : inflateRawSync(payload, { maxOutputLength: reserved });
    if (result.length !== size || crc32(result) !== checksum)
      throw new Error(`Corrupt ZIP entry: ${name}`);
    remaining += reserved - result.length;
    // Large documents are consumed once and cannot be reused as image assets.
    if (size <= ASSET_LIMIT) entry.content = result;
    return result;
  };
}

export function parseTldraw(
  bytes: Uint8Array,
  extension: ".tldr" | ".tldraw",
  { maxZipDecompressedBytes = defaultMaxZipDecompressedBytes } = {},
): ParsedDocument {
  if (extension === ".tldr" && bytes.length > maxDocumentBytes)
    throw new Error("Document exceeds size limit");
  const isZip = extension === ".tldraw" && bytes[0] === 0x50 && bytes[1] === 0x4b;
  const read = isZip
    ? zipReader(
        Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        maxZipDecompressedBytes,
      )
    : undefined;
  const payload = read ? read("document.json", maxDocumentBytes) : bytes;
  if (!payload) throw new Error("Missing document.json in ZIP archive");
  if (payload.length > maxDocumentBytes) throw new Error("Document exceeds size limit");
  const input: unknown = JSON.parse(utf8.decode(payload).replace(/^\uFEFF/, ""));
  return parseDocument(input, {
    sourceId: hash(bytes),
    readAsset: read && ((name) => read(name, ASSET_LIMIT)),
  });
}
