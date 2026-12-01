import type { Database } from "bun:sqlite";
import {
  LIBRARY_PAGE_LIMIT,
  type LiveElement,
  type createLibraryItem,
  type libraryFilters,
  type libraryItem,
  type patchLibraryItem,
} from "@whiteboard/shared";
import type { z } from "zod";
import { HttpError } from "./errors";

type LibraryItem = z.output<typeof libraryItem>;
type LibraryRow = Omit<LibraryItem, "elements"> & { elementsJson: string };
const itemLimit = 500;
const itemColumns =
  "id, name, category, elements_json AS elementsJson, created_at AS createdAt, updated_at AS updatedAt";

function fromRow({ elementsJson, ...metadata }: LibraryRow): LibraryItem {
  return { ...metadata, elements: JSON.parse(elementsJson) as LiveElement[] };
}

function stripOrigin(element: LiveElement): LiveElement {
  const { customData } = element;
  if (!customData) return element;
  const whiteboard = customData.whiteboard;
  if (typeof whiteboard !== "object" || whiteboard === null || !("origin" in whiteboard))
    return element;
  const { origin: _origin, ...metadata } = whiteboard;
  const { whiteboard: _whiteboard, ...restCustom } = customData;
  const nextCustom = Object.keys(metadata).length
    ? { ...restCustom, whiteboard: metadata }
    : restCustom;
  if (Object.keys(nextCustom).length) return { ...element, customData: nextCustom };
  const { customData: _customData, ...rest } = element;
  return rest;
}

export class Library {
  constructor(private readonly db: Database) {}

  list({ q, category, limit, offset }: z.output<typeof libraryFilters>) {
    // At most 500 metadata rows. Load scene JSON only for items on the requested page.
    const all = this.db
      .query<Pick<LibraryRow, "id" | "name" | "category">, []>(
        "SELECT id, name, category FROM library_items ORDER BY updated_at DESC, rowid DESC",
      )
      .all();
    const search = q?.toLowerCase();
    const matches = all.filter(
      (item) =>
        (category === undefined || item.category === category) &&
        (!search ||
          item.name.toLowerCase().includes(search) ||
          item.category.toLowerCase().includes(search)),
    );
    const items: LibraryItem[] = [];
    const categories = [...new Set(all.map((item) => item.category).filter(Boolean))].sort();
    const total = matches.length;
    const get = this.db.query<LibraryRow, [string]>(
      `SELECT ${itemColumns} FROM library_items WHERE id = ?`,
    );
    // The null cursor takes at least as many bytes as any numeric cursor.
    let bytes = Buffer.byteLength(JSON.stringify({ items, categories, total, nextOffset: null }));
    for (const { id } of matches.slice(offset, offset + limit)) {
      const row = get.get(id);
      if (!row) throw new HttpError(404, "Library item not found");
      const { elementsJson, ...metadata } = row;
      const itemBytes =
        Buffer.byteLength(JSON.stringify({ ...metadata, elements: [] })) -
        2 +
        Buffer.byteLength(elementsJson) +
        Number(items.length > 0);
      if (bytes + itemBytes > LIBRARY_PAGE_LIMIT) {
        if (items.length === 0)
          throw new HttpError(413, "Library item exceeds the page byte limit", { id });
        break;
      }
      bytes += itemBytes;
      items.push(fromRow(row));
    }
    const next = offset + items.length;
    return { items, categories, total, nextOffset: next < total ? next : null };
  }

  private replaceAssetRefs(id: string, elements: LiveElement[]) {
    const hashes = new Set(
      elements.filter((element) => element.type === "image").map(({ fileId }) => fileId),
    );
    const exists = this.db.query("SELECT 1 FROM assets WHERE sha256 = ?");
    const insert = this.db.query("INSERT INTO library_asset_refs VALUES (?, ?)");
    this.db.run("DELETE FROM library_asset_refs WHERE library_item_id = ?", [id]);
    for (const hash of hashes) {
      if (!hash || !exists.get(hash)) {
        throw new HttpError(400, "Library image requires an uploaded asset", { fileId: hash });
      }
      insert.run(id, hash);
    }
  }

  create(input: z.output<typeof createLibraryItem>): LibraryItem {
    return this.db.transaction(() => {
      const count = this.db
        .query<{ total: number }, []>("SELECT COUNT(*) AS total FROM library_items")
        .get();
      if (count && count.total >= itemLimit) throw new HttpError(409, "Library item limit reached");
      const id = crypto.randomUUID();
      const now = Date.now();
      const elements = input.elements.map(stripOrigin);
      this.db.run(
        "INSERT INTO library_items (id, name, category, elements_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        [id, input.name, input.category, JSON.stringify(elements), now, now],
      );
      this.replaceAssetRefs(id, elements);
      return { id, ...input, elements, createdAt: now, updatedAt: now };
    })();
  }

  patch(id: string, input: z.output<typeof patchLibraryItem>) {
    const { name, category } = input;
    const elements = input.elements?.map(stripOrigin);
    return this.db.transaction(() => {
      const row = this.db
        .query<LibraryRow, [string | null, string | null, string | null, number, string]>(
          `UPDATE library_items SET
            name = COALESCE(?, name), category = COALESCE(?, category),
            elements_json = COALESCE(?, elements_json), updated_at = MAX(?, updated_at + 1)
          WHERE id = ? RETURNING ${itemColumns}`,
        )
        .get(
          name ?? null,
          category ?? null,
          elements ? JSON.stringify(elements) : null,
          Date.now(),
          id,
        );
      if (!row) throw new HttpError(404, "Library item not found");
      const item = fromRow(row);
      if (elements) {
        this.replaceAssetRefs(id, elements);
      } else {
        const cleaned = item.elements.map(stripOrigin);
        if (cleaned.some((element, index) => element !== item.elements[index])) {
          this.db.run("UPDATE library_items SET elements_json = ? WHERE id = ?", [
            JSON.stringify(cleaned),
            id,
          ]);
          item.elements = cleaned;
        }
      }
      return item;
    })();
  }

  remove(id: string) {
    const { changes } = this.db.run("DELETE FROM library_items WHERE id = ?", [id]);
    if (changes === 0) throw new HttpError(404, "Library item not found");
  }
}
