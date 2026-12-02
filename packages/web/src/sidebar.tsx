import type { BoardMetadata, FeedbackTarget, Project } from "@whiteboard/shared";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import {
  type BoardInput,
  createBoard,
  createProject,
  deleteBoard,
  deleteProject,
  updateBoard,
  updateProject,
} from "./api";
import { Icon } from "./icons";
import { boardPath } from "./route";
import { ErrorText, FormDialog, IconButton, Menu, useAction, useStored } from "./ui";
import type { Workspace, useWorkspace } from "./workspace";

const rootProject = "default";

type Editing =
  | { kind: "new-project"; parentId: string | null }
  | { kind: "edit-project" | "delete-project"; project: Project }
  | { kind: "new-board"; projectId: string }
  | { kind: "edit-board" | "delete-board"; board: BoardMetadata };

type Node = { project: Project; depth: number; children: Node[]; boards: BoardMetadata[] };

export function projectTree(
  projects: readonly Project[],
  boards: readonly BoardMetadata[],
  search = "",
): Node[] {
  const query = search.trim().toLowerCase();
  function build(parentId: string | null, depth: number): Node[] {
    return projects
      .filter((project) => project.parentId === parentId)
      .map((project) => ({
        project,
        depth,
        children: build(project.id, depth + 1),
        boards: boards.filter((board) => board.projectId === project.id),
      }))
      .filter(
        ({ project, children, boards: own }) =>
          !query || own.length || children.length || project.name.toLowerCase().includes(query),
      );
  }
  return build(null, 0);
}

const flatten = (nodes: Node[]): Node[] =>
  nodes.flatMap((node) => [node, ...flatten(node.children)]);

const text = (form: FormData, name: string) => String(form.get(name) ?? "").trim();
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function Sidebar({
  hidden,
  workspace,
  boardId,
  onOpen,
  onClose,
}: {
  hidden: boolean;
  workspace: ReturnType<typeof useWorkspace>;
  boardId: string;
  onOpen: (id: string, force?: boolean) => Promise<boolean>;
  onClose: () => void;
}) {
  const { data, error, refresh, query, setQuery, archived, setArchived } = workspace;
  const [editing, setEditing] = useState<Editing>();
  const [collapsed, setCollapsed] = useStored<string[]>("collapsed-projects", []);
  const archive = useAction();
  const current = data?.boards.find(({ id }) => id === boardId);
  const tree = data && projectTree(data.projects, data.visible, query);

  async function setBoardArchived(board: BoardMetadata, value: boolean) {
    if (await archive.run(() => updateBoard(board.id, { archived: value }))) await refresh();
  }

  function openBoard(event: MouseEvent, id: string) {
    // Leave new-tab and new-window clicks to the browser.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (id === boardId) onClose();
    else void openAndClose(id);
  }

  async function openAndClose(id: string, force?: boolean) {
    const opened = await onOpen(id, force);
    if (opened) onClose();
    return opened;
  }

  function renderBoard(board: BoardMetadata) {
    return (
      <li key={board.id} className="row">
        <a
          className="row-main"
          href={boardPath(board.id)}
          aria-current={board.id === boardId ? "page" : undefined}
          title={board.description || board.name}
          onClick={(event) => openBoard(event, board.id)}
        >
          <Icon name="board" />
          <span className="row-name">{board.name}</span>
          {board.archivedAt !== null && <span className="tag">Archived</span>}
        </a>
        <CopyBoardLink boardId={board.id} />
        <Menu label={`Actions for board ${board.name}`}>
          <button type="button" onClick={() => setEditing({ kind: "edit-board", board })}>
            Board settings…
          </button>
          <button type="button" onClick={() => setBoardArchived(board, board.archivedAt === null)}>
            {board.archivedAt === null ? "Archive" : "Restore"}
          </button>
          {board.id !== "default" && (
            <button
              type="button"
              className="destructive"
              onClick={() => setEditing({ kind: "delete-board", board })}
            >
              Delete…
            </button>
          )}
        </Menu>
      </li>
    );
  }

  function renderProject({ project, children, boards }: Node) {
    const open = !!query.trim() || !collapsed.includes(project.id);
    return (
      <li key={project.id}>
        <div className="row project">
          <button
            type="button"
            className="row-main"
            aria-expanded={open}
            title={project.description || project.name}
            onClick={() =>
              setCollapsed(
                open
                  ? [...collapsed, project.id]
                  : collapsed.filter((entry) => entry !== project.id),
              )
            }
          >
            <Icon name="chevron" />
            <span className="row-name">{project.name}</span>
          </button>
          <Menu label={`Actions for project ${project.name}`}>
            <button
              type="button"
              onClick={() => setEditing({ kind: "new-board", projectId: project.id })}
            >
              New board…
            </button>
            <button
              type="button"
              onClick={() => setEditing({ kind: "new-project", parentId: project.id })}
            >
              New subproject…
            </button>
            <button type="button" onClick={() => setEditing({ kind: "edit-project", project })}>
              Project settings…
            </button>
            {project.id !== rootProject && (
              <button
                type="button"
                className="destructive"
                onClick={() => setEditing({ kind: "delete-project", project })}
              >
                Delete…
              </button>
            )}
          </Menu>
        </div>
        {open && (
          <ul>
            {boards.map(renderBoard)}
            {children.map(renderProject)}
            {!boards.length && !children.length && <li className="row-empty">No boards</li>}
          </ul>
        )}
      </li>
    );
  }

  return (
    <>
      <nav className="surface sidebar" aria-label="Boards" hidden={hidden}>
        <header className="panel-header">
          <h2>Boards</h2>
          <IconButton
            icon="folder"
            label="New project"
            disabled={!data}
            onClick={() => setEditing({ kind: "new-project", parentId: null })}
          />
          <IconButton
            icon="plus"
            label="New board"
            disabled={!data}
            onClick={() =>
              setEditing({ kind: "new-board", projectId: current?.projectId ?? rootProject })
            }
          />
          <IconButton icon="close" label="Close boards" onClick={onClose} />
        </header>
        <div className="sidebar-tools">
          <label className="search">
            <span className="sr-only">Search boards</span>
            <Icon name="search" />
            <input
              type="search"
              value={query}
              placeholder="Search boards"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={archived}
              onChange={(event) => setArchived(event.target.checked)}
            />
            Show archived
          </label>
        </div>
        <div className="panel-scroll">
          <ErrorText>{archive.error}</ErrorText>
          {error && (
            <div className="notice">
              <ErrorText>{error}</ErrorText>
              <button type="button" className="button" onClick={refresh}>
                Try again
              </button>
            </div>
          )}
          {!data && !error && <p className="notice">Loading boards…</p>}
          {tree && !tree.length && (
            <div className="notice">
              <p>No boards match “{query.trim()}”.</p>
              <button type="button" className="button" onClick={() => setQuery("")}>
                Clear search
              </button>
            </div>
          )}
          {tree && <ul className="tree">{tree.map(renderProject)}</ul>}
        </div>
      </nav>
      {data && editing && (
        <Editor
          key={editing.kind}
          editing={editing}
          data={data}
          boardId={boardId}
          onOpen={openAndClose}
          onChanged={refresh}
          onClose={() => setEditing(undefined)}
        />
      )}
    </>
  );
}

async function copyText(text: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // Older browsers and denied clipboard access can still support a selection-based copy.
  }

  const focused = document.activeElement;
  const selection = document.getSelection();
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index))
    : [];
  const input = document.createElement("textarea");
  input.value = text;
  input.readOnly = true;
  input.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  document.body.append(input);
  try {
    input.select();
    return document.execCommand("copy");
  } finally {
    input.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    if (selection && ranges.length) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
}

function CopyBoardLink({ boardId }: { boardId: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<number | undefined>(undefined);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  async function copy(event: MouseEvent) {
    event.stopPropagation();
    const url = new URL(`/boards/${encodeURIComponent(boardId)}`, window.location.origin);
    const copied = await copyText(url.href).then(
      (result) => result !== false,
      () => false,
    );
    if (!mounted.current) return;
    clearTimeout(timer.current);
    setState(copied ? "copied" : "failed");
    timer.current = window.setTimeout(() => setState("idle"), 1500);
  }

  const label = state === "copied" ? "Board link copied" : "Copy board link";
  return (
    <IconButton
      className="row-action"
      icon={state === "copied" ? "check" : state === "failed" ? "alert" : "link"}
      label={label}
      title={state === "copied" ? "Copied" : state === "failed" ? "Could not copy link" : label}
      onClick={copy}
    />
  );
}

function Editor({
  editing,
  data,
  boardId,
  onOpen,
  onChanged,
  onClose,
}: {
  editing: Editing;
  data: Workspace;
  boardId: string;
  onOpen: (id: string, force?: boolean) => Promise<boolean>;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const nodes = flatten(projectTree(data.projects, data.boards));

  switch (editing.kind) {
    case "new-project":
    case "edit-project": {
      const project = editing.kind === "edit-project" ? editing.project : undefined;
      const parent = editing.kind === "new-project" ? editing.parentId : editing.project.parentId;
      const self = nodes.find((node) => node.project.id === project?.id);
      const own = new Set((self ? flatten([self]) : []).map((node) => node.project.id));
      return (
        <FormDialog
          title={project ? "Project settings" : "New project"}
          submit={project ? "Save" : "Create project"}
          onClose={onClose}
          action={async (form) => {
            const input = {
              name: text(form, "name"),
              description: text(form, "description"),
              parentId: text(form, "parentId") || null,
            };
            await (project ? updateProject(project.id, input) : createProject(input));
            await onChanged();
          }}
        >
          <NameField value={project?.name} />
          {project?.id !== rootProject && (
            <ProjectField
              label="Inside"
              name="parentId"
              value={parent ?? ""}
              nodes={nodes.filter((node) => !own.has(node.project.id))}
              none="No parent project"
            />
          )}
          <DescriptionField value={project?.description} />
        </FormDialog>
      );
    }
    case "delete-project": {
      const { project } = editing;
      const boards = data.boards.filter(({ projectId }) => projectId === project.id).length;
      const children = data.projects.filter(({ parentId }) => parentId === project.id).length;
      const root = data.projects.find(({ id }) => id === rootProject)?.name ?? "Default";
      return (
        <FormDialog
          danger
          title={`Delete “${project.name}”?`}
          submit="Delete project"
          onClose={onClose}
          action={async () => {
            await deleteProject(project.id, boards + children > 0);
            await onChanged();
          }}
        >
          <p>
            {boards > 0 && `${plural(boards, "board")} will move to “${root}”. `}
            {children > 0 && `${plural(children, "subproject")} will move to the top level. `}
            {boards + children > 0 ? "No boards are deleted." : "This project is empty."}
          </p>
        </FormDialog>
      );
    }
    case "new-board":
    case "edit-board": {
      const board = editing.kind === "edit-board" ? editing.board : undefined;
      return (
        <FormDialog
          title={board ? "Board settings" : "New board"}
          submit={board ? "Save" : "Create board"}
          onClose={onClose}
          action={async (form) => {
            const input: BoardInput = {
              name: text(form, "name"),
              projectId: text(form, "projectId"),
              description: text(form, "description"),
            };
            // Without a choice of targets, the board keeps the one it has.
            if (form.has("feedbackTargetId")) {
              const target = text(form, "feedbackTargetId") || null;
              // An unchanged target may have been removed from the server since it was chosen.
              if (target !== (board?.feedbackTargetId ?? null)) input.feedbackTargetId = target;
            }
            const saved = await (board ? updateBoard(board.id, input) : createBoard(input));
            await onChanged();
            if (!board) void onOpen(saved.id);
          }}
        >
          <NameField value={board?.name} />
          <ProjectField
            label="Project"
            name="projectId"
            value={editing.kind === "new-board" ? editing.projectId : editing.board.projectId}
            nodes={nodes}
          />
          <DescriptionField value={board?.description} />
          {data.targets.length > 1 && (
            <TargetField value={board?.feedbackTargetId ?? ""} targets={data.targets} />
          )}
        </FormDialog>
      );
    }
    case "delete-board": {
      const { board } = editing;
      return (
        <FormDialog
          danger
          title={`Delete “${board.name}”?`}
          submit="Delete board"
          onClose={onClose}
          action={async () => {
            await deleteBoard(board.id);
            if (board.id === boardId) await onOpen(rootProject, true);
            await onChanged();
          }}
        >
          <p>
            This permanently deletes the board, its comments and its delivery history. To keep them,
            archive the board instead.
          </p>
        </FormDialog>
      );
    }
  }
}

function NameField({ value = "" }: { value?: string }) {
  return (
    <label className="field">
      <span>Name</span>
      <input name="name" defaultValue={value} maxLength={128} required autoComplete="off" />
    </label>
  );
}

function DescriptionField({ value = "" }: { value?: string }) {
  return (
    <label className="field">
      <span>Description</span>
      <textarea name="description" defaultValue={value} maxLength={4096} rows={3} />
    </label>
  );
}

function ProjectField({
  label,
  name,
  value,
  nodes,
  none,
}: { label: string; name: string; value: string; nodes: Node[]; none?: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      <select name={name} defaultValue={value}>
        {none && <option value="">{none}</option>}
        {nodes.map(({ project, depth }) => (
          <option key={project.id} value={project.id}>
            {"   ".repeat(depth) + project.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function TargetField({ value, targets }: { value: string; targets: FeedbackTarget[] }) {
  return (
    <label className="field">
      <span>Default agent target</span>
      <select name="feedbackTargetId" defaultValue={value}>
        <option value="">None</option>
        {value && !targets.some(({ id }) => id === value) && (
          <option value={value}>{value} (no longer configured)</option>
        )}
        {targets.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}
