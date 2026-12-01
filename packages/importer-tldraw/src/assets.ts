import { ASSET_LIMIT } from "@whiteboard/shared";
import { type AssetReader, type SourceRecord, hash, isZipMemberPath } from "./parser";

export type ImportAsset = {
  hash: string;
  size: number;
  read: () => Promise<Uint8Array | undefined>;
};

function assetMetadata(bytes: Uint8Array | undefined, read: ImportAsset["read"]) {
  if (bytes?.length && bytes.length <= ASSET_LIMIT) {
    return { hash: hash(bytes), size: bytes.length, read };
  }
}

export function assetResolver(readAsset?: AssetReader) {
  // A missing path and a present member with invalid contents have different fallback behavior.
  const members = new Map<string, Promise<ImportAsset | null | undefined>>();

  async function resolveMember(path: string) {
    const read = async () => readAsset?.(path);
    const bytes = await read();
    return bytes === undefined ? undefined : (assetMetadata(bytes, read) ?? null);
  }

  return async (record: SourceRecord): Promise<ImportAsset | undefined> => {
    const { src, name } = record.props;
    if (typeof src === "string" && src.startsWith("data:")) {
      const read = async () => {
        const match = /^data:image\/[^,;]+(?:;[^,;]+)*;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(src);
        if (match?.[1] && match[1].length <= Math.ceil(ASSET_LIMIT / 3) * 4) {
          return Buffer.from(match[1], "base64");
        }
      };
      return assetMetadata(await read(), read);
    }
    if (!readAsset) return undefined;

    const paths = new Set<string>();
    const add = (value: string) => {
      const path = value.replace(/^\.\//, "");
      if (isZipMemberPath(path)) {
        paths.add(path);
        paths.add(`assets/${path}`);
      }
    };
    if (typeof src === "string") add(src.replace(/^asset:(?:\/\/)?/, ""));
    add(record.id.replace(/^asset:/, ""));
    if (typeof name === "string") add(name);
    for (const path of paths) {
      let member = members.get(path);
      if (!member) {
        member = resolveMember(path);
        members.set(path, member);
      }
      const asset = await member;
      if (asset !== undefined) return asset ?? undefined;
    }
  };
}
