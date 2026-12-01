import {
  CaptureUpdateAction,
  exportToSvg,
  getCommonBounds,
  restoreElements,
} from "@excalidraw/excalidraw";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { BinaryFiles } from "@excalidraw/excalidraw/types";
import type { LiveElement } from "@whiteboard/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type LibraryItem,
  createLibraryItem,
  deleteLibraryItem,
  listLibrary,
  updateLibraryItem,
} from "./api";
import type { Editor, Theme } from "./canvas";
import { loadFile } from "./files";
import { Icon } from "./icons";
import {
  LIBRARY_ELEMENT_LIMIT,
  fromLibrary,
  selectionOf,
  toLibrary,
  withAttached,
} from "./library";
import { ErrorText, IconButton, Menu, useAction, useReport } from "./ui";

const PAGE = 40;

/** Excalidraw's elements and the shared schema describe the same data. */
const toShared = (elements: readonly ExcalidrawElement[]) =>
  elements as unknown as readonly LiveElement[];

/** Items can also come from agents, so fill in whatever Excalidraw needs to render them. */
const toExcalidraw = (elements: readonly LiveElement[]) =>
  restoreElements(elements as unknown as ExcalidrawElement[], null).map((el) => ({
    ...el,
    index: null,
  })) as unknown as ExcalidrawElement[];

function useLibrary(query: string, category: string | undefined, session: number) {
  const report = useReport();
  const [items, setItems] = useState<LibraryItem[]>();
  const [categories, setCategories] = useState<string[]>([]);
  const [total, setTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [error, setError] = useState("");
  const turn = useRef(0);
  const q = query.trim();

  const load = useCallback(
    async (offset: number) => {
      const current = ++turn.current;
      try {
        const page = await listLibrary({ q, category, limit: PAGE, offset });
        if (current !== turn.current) return;
        setItems((shown = []) => {
          const added = new Set(page.items.map(({ id }) => id));
          // An item that changed since the last page moves to the front of the list.
          return offset ? [...shown.filter(({ id }) => !added.has(id)), ...page.items] : page.items;
        });
        setCategories(page.categories);
        setTotal(page.total);
        // The server limits pages by size too, so a page can hold fewer items than requested.
        setNextOffset(page.nextOffset);
        setError("");
      } catch (failure) {
        if (current === turn.current) setError(report(failure));
      }
    },
    [q, category, report],
  );
  const refresh = useCallback(() => load(0), [load]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new session reloads the library
  useEffect(() => {
    const timer = setTimeout(refresh, q ? 150 : 0);
    // Other devices use the same library.
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh, q, session]);

  const more = nextOffset === null ? undefined : () => load(nextOffset);
  return { items, categories, total, error, refresh, more };
}

export function LibraryPanel({
  editor,
  selectedIds,
  theme,
  session,
  onInserted,
  onClose,
}: {
  editor: Editor;
  selectedIds: readonly string[];
  theme: Theme;
  session: number;
  onInserted: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string>();
  const { items, categories, total, error, refresh, more } = useLibrary(query, category, session);
  const filtered = query.trim() !== "" || category !== undefined;

  // The last item of a category can be moved or deleted while its filter is on.
  useEffect(() => {
    if (items && category !== undefined && !categories.includes(category)) setCategory(undefined);
  }, [items, category, categories]);

  function insert(item: LibraryItem) {
    const { api, loadFiles } = editor;
    const restored = toExcalidraw(item.elements);
    const [left, top, right, bottom] = getCommonBounds(restored);
    const { width, height, scrollX, scrollY, zoom } = api.getAppState();
    const copies = fromLibrary(toShared(restored), {
      x: width / 2 / zoom.value - scrollX - (left + right) / 2,
      y: height / 2 / zoom.value - scrollY - (top + bottom) / 2,
    });
    const elements = copies as unknown as ExcalidrawElement[];
    loadFiles(elements);
    api.setActiveTool({ type: "selection" });
    api.updateScene({
      elements: [...api.getSceneElementsIncludingDeleted(), ...elements],
      appState: { ...selectionOf(copies), editingGroupId: null },
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });
    onInserted();
  }

  return (
    <aside
      className="surface library"
      aria-label="Library"
      onKeyDown={(event) => {
        // Forms inside the panel use Escape first.
        if (event.key === "Escape" && !event.defaultPrevented) onClose();
      }}
    >
      <header className="panel-header">
        <h2>Library</h2>
        <IconButton icon="close" label="Close library" onClick={onClose} />
      </header>
      {(filtered || total > 0) && (
        <div className="library-tools">
          <label className="search">
            <span className="sr-only">Search library</span>
            <Icon name="search" />
            <input
              type="search"
              value={query}
              placeholder="Search"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {categories.length > 0 && (
            <fieldset className="chips">
              <legend className="sr-only">Category</legend>
              {[undefined, ...categories].map((entry) => (
                <button
                  key={entry ?? ""}
                  type="button"
                  className="chip"
                  aria-pressed={category === entry}
                  onClick={() => setCategory(entry)}
                >
                  {entry ?? "All"}
                </button>
              ))}
            </fieldset>
          )}
        </div>
      )}
      <div className="panel-scroll">
        {error && (
          <div className="notice">
            <ErrorText>{error}</ErrorText>
            <button type="button" className="button" onClick={refresh}>
              Try again
            </button>
          </div>
        )}
        {!items && !error && <p className="notice">Loading library…</p>}
        {items && !items.length && (
          <div className="library-empty">
            {filtered ? (
              <p>Nothing matches.</p>
            ) : (
              <>
                <h3>Nothing saved yet</h3>
                <p>Save shapes you use often, then add them to any board with one click.</p>
              </>
            )}
          </div>
        )}
        {items && items.length > 0 && (
          <ul className="library-items">
            {items.map((item) => (
              <Item
                key={item.id}
                item={item}
                theme={theme}
                categories={categories}
                onInsert={() => insert(item)}
                onChanged={refresh}
              />
            ))}
          </ul>
        )}
        {more && (
          <button type="button" className="button library-more" onClick={more}>
            Show more
          </button>
        )}
      </div>
      <SaveSelection
        editor={editor}
        selectedIds={selectedIds}
        categories={categories}
        category={category}
        onSaved={() => {
          setQuery("");
          void refresh();
        }}
      />
    </aside>
  );
}

function CategoryField({ value, categories }: { value: string; categories: readonly string[] }) {
  return (
    <>
      <input
        className="input"
        name="category"
        aria-label="Category"
        placeholder="Category (optional)"
        defaultValue={value}
        maxLength={60}
        autoComplete="off"
        list="library-categories"
      />
      <datalist id="library-categories">
        {categories.map((entry) => (
          <option key={entry} value={entry} />
        ))}
      </datalist>
    </>
  );
}

const field = (form: HTMLFormElement, name: string) =>
  String(new FormData(form).get(name) ?? "").trim();

function SaveSelection({
  editor: { api },
  selectedIds,
  categories,
  category,
  onSaved,
}: {
  editor: Editor;
  selectedIds: readonly string[];
  categories: readonly string[];
  category: string | undefined;
  onSaved: () => void;
}) {
  const [naming, setNaming] = useState(false);
  const { pending, error, setError, run } = useAction();
  const name = useRef<HTMLInputElement>(null);
  const empty = selectedIds.length === 0;

  useEffect(() => {
    if (naming) name.current?.focus();
  }, [naming]);

  async function save(form: HTMLFormElement) {
    const chosen = withAttached(toShared(api.getSceneElements()), selectedIds);
    if (!chosen.length) throw new Error("Select something on the board first.");
    if (chosen.length > LIBRARY_ELEMENT_LIMIT) {
      throw new Error(`Select no more than ${LIBRARY_ELEMENT_LIMIT} elements.`);
    }
    if (chosen.some((el) => el.type === "image" && !el.fileId)) {
      throw new Error("An image is still uploading. Try again in a moment.");
    }
    const [left, top] = getCommonBounds(chosen as unknown as ExcalidrawElement[]);
    await createLibraryItem({
      name: field(form, "name"),
      category: field(form, "category"),
      elements: toLibrary(chosen, { left, top }),
    });
    setNaming(false);
    onSaved();
  }

  if (!naming || empty) {
    return (
      <footer className="library-save">
        <button
          type="button"
          className="button wide"
          disabled={empty}
          onClick={() => {
            setError("");
            setNaming(true);
          }}
        >
          <Icon name="plus" />
          Save selection
        </button>
        {empty && <p className="hint">Select something on the board to save it.</p>}
      </footer>
    );
  }
  return (
    <form
      className="library-save"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        void run(() => save(form));
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        setNaming(false);
      }}
    >
      <input
        ref={name}
        className="input"
        name="name"
        aria-label="Name"
        placeholder="Name"
        maxLength={120}
        required
        autoComplete="off"
      />
      <CategoryField value={category ?? ""} categories={categories} />
      <ErrorText>{error}</ErrorText>
      <div className="form-actions">
        <button type="button" className="button quiet" onClick={() => setNaming(false)}>
          Cancel
        </button>
        <button type="submit" className="button primary" disabled={pending}>
          Save
        </button>
      </div>
    </form>
  );
}

function Item({
  item,
  theme,
  categories,
  onInsert,
  onChanged,
}: {
  item: LibraryItem;
  theme: Theme;
  categories: readonly string[];
  onInsert: () => void;
  onChanged: () => Promise<void>;
}) {
  const [mode, setMode] = useState<"edit" | "delete">();
  const { pending, error, setError, run } = useAction();
  const { id, name, category } = item;

  function change(next: typeof mode) {
    setError("");
    setMode(next);
  }

  return (
    <li className="library-item">
      <button type="button" className="library-insert" title={`Insert ${name}`} onClick={onInsert}>
        <Preview item={item} theme={theme} />
        <span className="sr-only">Insert {name}</span>
      </button>
      {mode === "edit" ? (
        <form
          className="library-edit"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            void run(async () => {
              await updateLibraryItem(id, {
                name: field(form, "name"),
                category: field(form, "category"),
              });
              setMode(undefined);
              await onChanged();
            });
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            change(undefined);
          }}
        >
          <input
            // biome-ignore lint/a11y/noAutofocus: the operator just asked to rename the item
            autoFocus
            className="input"
            name="name"
            aria-label="Name"
            defaultValue={name}
            maxLength={120}
            required
            autoComplete="off"
          />
          <CategoryField value={category} categories={categories} />
          <div className="form-actions">
            <button type="button" className="button quiet" onClick={() => change(undefined)}>
              Cancel
            </button>
            <button type="submit" className="button primary" disabled={pending}>
              Save
            </button>
          </div>
        </form>
      ) : mode === "delete" ? (
        <div className="library-edit">
          <p>Delete “{name}”? Copies on boards stay.</p>
          <div className="form-actions">
            <button type="button" className="button quiet" onClick={() => change(undefined)}>
              Keep
            </button>
            <button
              type="button"
              className="button danger"
              disabled={pending}
              onClick={() =>
                run(async () => {
                  await deleteLibraryItem(id);
                  await onChanged();
                })
              }
            >
              Delete
            </button>
          </div>
        </div>
      ) : (
        <div className="library-caption">
          <span className="library-name" title={name}>
            {name}
          </span>
          {category && <span className="hint">{category}</span>}
          <Menu label={`Actions for ${name}`}>
            <button type="button" onClick={() => change("edit")}>
              Rename or move
            </button>
            <button type="button" className="destructive" onClick={() => change("delete")}>
              Delete…
            </button>
          </Menu>
        </div>
      )}
      <ErrorText>{error}</ErrorText>
    </li>
  );
}

/** Draws the saved elements themselves, with their images. */
function Preview({ item, theme }: { item: LibraryItem; theme: Theme }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    async function render() {
      const fileIds = new Set(
        item.elements.flatMap(({ type, fileId }) => (type === "image" && fileId ? [fileId] : [])),
      );
      const loaded = await Promise.all(
        [...fileIds].map((fileId) => loadFile(fileId, abort.signal)),
      );
      const files: BinaryFiles = Object.fromEntries(loaded.map((file) => [file.id, file]));
      const svg = await exportToSvg({
        elements: toExcalidraw(item.elements) as Parameters<typeof exportToSvg>[0]["elements"],
        files,
        appState: { exportBackground: false, exportWithDarkMode: theme === "dark" },
        exportPadding: 8,
        skipInliningFonts: true,
      });
      if (abort.signal.aborted) return;
      svg.removeAttribute("width");
      svg.removeAttribute("height");
      // Excalidraw wraps linked elements in links. A click must insert the item instead.
      for (const link of svg.querySelectorAll("a")) link.replaceWith(...link.childNodes);
      frame.current?.replaceChildren(svg);
      setFailed(false);
    }
    render().catch(() => {
      if (!abort.signal.aborted) setFailed(true);
    });
    return () => abort.abort();
  }, [item, theme]);

  return (
    <>
      <span ref={frame} className="library-preview" aria-hidden="true" />
      {failed && <span className="hint">No preview</span>}
    </>
  );
}
