import type { Database } from "bun:sqlite";
import type { Project, createProject, patchProject } from "@whiteboard/shared";
import type { z } from "zod";
import { HttpError } from "./errors";

export const rootProjectId = "default";
const fields =
  "id, parent_id AS parentId, slug, name, description, created_at AS createdAt, updated_at AS updatedAt";

export class Projects {
  constructor(private readonly db: Database) {}

  list() {
    return this.db.query<Project, []>(`SELECT ${fields} FROM projects ORDER BY name, id`).all();
  }

  get(id: string) {
    const project = this.db
      .query<Project, [string]>(`SELECT ${fields} FROM projects WHERE id = ?`)
      .get(id);
    if (!project) throw new HttpError(404, "Project not found");
    return project;
  }

  private checkSlug(slug: string, parentId: string | null, except?: string) {
    if (
      this.db
        .query("SELECT 1 FROM projects WHERE slug = ? AND parent_id IS ? AND id IS NOT ?")
        .get(slug, parentId, except ?? null)
    ) {
      throw new HttpError(409, "Project slug already exists under this parent");
    }
  }

  create(input: z.output<typeof createProject>) {
    return this.db.transaction(() => {
      const id = crypto.randomUUID();
      const { name, slug = id, parentId = null, description = "" } = input;
      if (parentId !== null) this.get(parentId);
      this.checkSlug(slug, parentId);
      const now = Date.now();
      this.db.run(
        "INSERT INTO projects (id, parent_id, slug, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [id, parentId, slug, name, description, now, now],
      );
      return this.get(id);
    })();
  }

  patch(id: string, input: z.output<typeof patchProject>) {
    return this.db.transaction(() => {
      const old = this.get(id);
      const { parentId = old.parentId, name = old.name, description = old.description } = input;
      if (parentId !== old.parentId) {
        if (id === rootProjectId)
          throw new HttpError(409, "The default project must stay at the root");
        if (parentId !== null) {
          this.get(parentId);
          const cycle = this.db
            .query(`
            WITH RECURSIVE ancestors(id) AS (
              SELECT ? UNION SELECT p.parent_id FROM projects p JOIN ancestors a ON p.id = a.id
            ) SELECT 1 FROM ancestors WHERE id = ?
          `)
            .get(parentId, id);
          if (cycle) throw new HttpError(409, "Project parent would create a cycle");
        }
        this.checkSlug(old.slug, parentId, id);
      }
      this.db.run(
        "UPDATE projects SET parent_id = ?, name = ?, description = ?, updated_at = ? WHERE id = ?",
        [parentId, name, description, Date.now(), id],
      );
      return this.get(id);
    })();
  }

  remove(id: string, force: boolean) {
    this.db.transaction(() => {
      this.get(id);
      if (id === rootProjectId) throw new HttpError(409, "The default project cannot be deleted");
      const children = this.db
        .query<{ id: string; slug: string }, [string]>(
          "SELECT id, slug FROM projects WHERE parent_id = ?",
        )
        .all(id);
      if (
        !force &&
        (children.length ||
          this.db.query("SELECT 1 FROM boards WHERE project_id = ? LIMIT 1").get(id))
      ) {
        throw new HttpError(409, "Project contains boards or child projects");
      }
      // Force promotes direct children to top-level projects and moves boards to the default project.
      for (const child of children) this.checkSlug(child.slug, null, id);
      const now = Date.now();
      this.db.run("UPDATE boards SET project_id = ?, updated_at = ? WHERE project_id = ?", [
        rootProjectId,
        now,
        id,
      ]);
      this.db.exec("PRAGMA defer_foreign_keys = ON");
      this.db.run("DELETE FROM projects WHERE id = ?", [id]);
      this.db.run("UPDATE projects SET parent_id = NULL, updated_at = ? WHERE parent_id = ?", [
        now,
        id,
      ]);
    })();
  }
}
