import { randomBytes } from "node:crypto";
import { z } from "zod";
import { documentSchema, wordCount, type DocumentBlock, type PageIcon, type PageSummary } from "../lib/document";
import { fileList } from "../lib/database/property-types/files";
import type { DatabasePayload } from "../lib/database/types";
import {
  extractBlockFileIds,
  extractDatabaseIds,
  isValidShareToken,
  publicPagePath,
  publicShareInputSchema,
  rewritePublicFileUrls,
  shareUserInputSchema,
  type AvailableUser,
  type PageAccessRole,
  type PageShareState,
  type PageShareUser,
  type PublicPagePayload,
  type ShareRole,
} from "../lib/share";
import { AppError, access, type Actor } from "./actor";
import type { Database, Sql } from "./database";
import { readDatabasePayload } from "./database-read";
import type { FileStore } from "./files";

type Row = Record<string, unknown>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ANCESTOR_HOPS = 64;

export type PageAccess = {
  ownerWorkspaceId: string;
  role: PageAccessRole;
  inWorkspace: boolean;
  canEdit: boolean;
  canShare: boolean;
  ownerName?: string;
};

function newShareToken(): string {
  return randomBytes(24).toString("base64url");
}

async function workspaceOwnerName(sql: Sql, workspaceId: string): Promise<string | undefined> {
  const [owner] = await sql.query(
    "SELECT u.display_name FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=$1 AND m.role='owner' LIMIT 1",
    [workspaceId],
  );
  const name = owner?.display_name ? String(owner.display_name).trim() : "";
  return name || undefined;
}

/**
 * Resolves the caller's effective access to a page — either as a member of the
 * page's own workspace, or via an explicit `page_shares` grant on the page or
 * one of its live ancestors (including a parent database page for database rows).
 *
 * Unauthorized or foreign pages always answer `404 not_found` so an unshared UUID
 * cannot be probed.
 */
export async function resolvePageAccess(
  sql: Sql,
  actor: Actor,
  pageId: string,
  includeTrash = false,
): Promise<{ row: Row; access: PageAccess }> {
  const membershipRole = await access(sql, actor);
  const [row] = await sql.query("SELECT * FROM pages WHERE id=$1", [pageId]);
  if (!row || (!includeTrash && row.deleted_at)) {
    throw new AppError(404, "not_found", "This page is unavailable.");
  }

  const workspaceId = String(row.workspace_id);
  if (workspaceId === actor.workspaceId) {
    return {
      row,
      access: {
        ownerWorkspaceId: workspaceId,
        role: membershipRole === "viewer" ? "viewer" : "owner",
        inWorkspace: true,
        canEdit: membershipRole !== "viewer",
        canShare: membershipRole !== "viewer",
      },
    };
  }

  // Foreign workspace: trashed pages are never reachable via shares.
  if (row.deleted_at) throw new AppError(404, "not_found", "This page is unavailable.");

  // Walk up parent_id (and database_id -> databases.page_id for database rows).
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: Row | undefined = row;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && current; hop += 1) {
    if (current.deleted_at) {
      // Any trashed ancestor closes the shared subtree immediately.
      throw new AppError(404, "not_found", "This page is unavailable.");
    }
    const currentId = String(current.id);
    if (seen.has(currentId)) break;
    seen.add(currentId);
    chain.push(currentId);

    let nextId: string | null = current.parent_id ? String(current.parent_id) : null;
    if (!nextId && current.database_id) {
      const [dbRow]: Row[] = await sql.query(
        "SELECT page_id FROM databases WHERE id=$1 AND workspace_id=$2",
        [String(current.database_id), workspaceId],
      );
      nextId = dbRow?.page_id ? String(dbRow.page_id) : null;
    }
    if (!nextId) break;
    const [parentRow]: Row[] = await sql.query(
      "SELECT * FROM pages WHERE id=$1 AND workspace_id=$2",
      [nextId, workspaceId],
    );
    current = parentRow;
  }

  if (!chain.length) throw new AppError(404, "not_found", "This page is unavailable.");
  const slots = chain.map((_, index) => `$${index + 2}`).join(",");
  const grants = await sql.query(
    `SELECT role FROM page_shares WHERE user_id=$1 AND page_id IN (${slots})`,
    [actor.userId, ...chain],
  );
  if (!grants.length) throw new AppError(404, "not_found", "This page is unavailable.");

  const role: ShareRole = grants.some((grant) => String(grant.role) === "editor") ? "editor" : "viewer";
  const ownerName = await workspaceOwnerName(sql, workspaceId);
  return {
    row,
    access: {
      ownerWorkspaceId: workspaceId,
      role,
      inWorkspace: false,
      canEdit: role === "editor",
      canShare: false,
      ownerName,
    },
  };
}

/**
 * Collects all live page IDs (direct shares + live descendants + database rows)
 * shared with `userId` outside `ownWorkspaceId`, along with the effective role
 * and root owner workspace.
 */
export async function listAccessibleForeignPages(
  sql: Sql,
  userId: string,
  ownWorkspaceId: string,
): Promise<{
  pages: { row: Row; role: ShareRole; ownerName?: string; direct: boolean }[];
  databaseIds: string[];
}> {
  const roots = await sql.query(
    `SELECT p.*, ps.role AS share_role
     FROM page_shares ps
     JOIN pages p ON p.id = ps.page_id
     WHERE ps.user_id=$1 AND p.workspace_id<>$2 AND p.deleted_at IS NULL
     ORDER BY p.position, p.created_at, p.id`,
    [userId, ownWorkspaceId],
  );
  if (!roots.length) return { pages: [], databaseIds: [] };

  const ownerNames = new Map<string, string | undefined>();
  const ownerOf = async (workspaceId: string) => {
    if (!ownerNames.has(workspaceId)) ownerNames.set(workspaceId, await workspaceOwnerName(sql, workspaceId));
    return ownerNames.get(workspaceId);
  };

  const byId = new Map<string, { row: Row; role: ShareRole; ownerName?: string; direct: boolean }>();
  const queue: { id: string; workspaceId: string; role: ShareRole }[] = [];

  for (const root of roots) {
    const id = String(root.id);
    const workspaceId = String(root.workspace_id);
    const role: ShareRole = String(root.share_role) === "editor" ? "editor" : "viewer";
    const ownerName = await ownerOf(workspaceId);
    const existing = byId.get(id);
    if (!existing || (role === "editor" && existing.role !== "editor")) {
      byId.set(id, { row: root, role, ownerName, direct: true });
    }
    queue.push({ id, workspaceId, role });
  }

  // Expand live non-row descendants of each shared page.
  while (queue.length) {
    const current = queue.shift()!;
    const children = await sql.query(
      "SELECT * FROM pages WHERE workspace_id=$1 AND parent_id=$2 AND deleted_at IS NULL AND database_id IS NULL ORDER BY position,created_at,id",
      [current.workspaceId, current.id],
    );
    for (const child of children) {
      const childId = String(child.id);
      const ownerName = await ownerOf(current.workspaceId);
      const existing = byId.get(childId);
      if (!existing) {
        byId.set(childId, { row: child, role: current.role, ownerName, direct: false });
        queue.push({ id: childId, workspaceId: current.workspaceId, role: current.role });
      } else if (current.role === "editor" && existing.role !== "editor") {
        existing.role = "editor";
        queue.push({ id: childId, workspaceId: current.workspaceId, role: "editor" });
      }
    }
  }

  // Also include databases owned by these accessible pages (and their rows' pages).
  const pageIds = [...byId.keys()];
  const databaseIds: string[] = [];
  if (pageIds.length) {
    const slots = pageIds.map((_, index) => `$${index + 1}`).join(",");
    const dbs = await sql.query(`SELECT id, page_id, workspace_id FROM databases WHERE page_id IN (${slots})`, pageIds);
    for (const db of dbs) {
      databaseIds.push(String(db.id));
      const parentEntry = byId.get(String(db.page_id));
      if (!parentEntry) continue;
      const rowPages = await sql.query(
        "SELECT * FROM pages WHERE database_id=$1 AND deleted_at IS NULL",
        [String(db.id)],
      );
      for (const rowPage of rowPages) {
        const rowId = String(rowPage.id);
        if (!byId.has(rowId)) {
          byId.set(rowId, { row: rowPage, role: parentEntry.role, ownerName: parentEntry.ownerName, direct: false });
        }
      }
    }
  }

  // Also collect databaseIds referenced inside blocks of accessible pages.
  for (const entry of byId.values()) {
    try {
      const blocks = JSON.parse(String(entry.row.content)) as DocumentBlock[];
      for (const dbId of extractDatabaseIds(blocks)) {
        if (!databaseIds.includes(dbId)) databaseIds.push(dbId);
      }
    } catch { /* ignore unparseable content */ }
  }

  return { pages: [...byId.values()], databaseIds };
}

async function databaseReferencesFile(sql: Sql, databaseId: string, fileId: string): Promise<boolean> {
  const cells = await sql.query(
    `SELECT c.value
     FROM database_cells c
     JOIN pages p ON p.id = c.row_id
     JOIN database_properties dp ON dp.id = c.property_id
     WHERE p.database_id=$1 AND p.deleted_at IS NULL AND dp.type='files' AND c.value LIKE $2`,
    [databaseId, `%${fileId}%`],
  );
  for (const cell of cells) {
    try {
      const parsed = JSON.parse(String(cell.value));
      if (fileList(parsed).some((ref) => ref.id === fileId)) return true;
    } catch { /* ignore malformed cell */ }
  }
  return false;
}

async function isEditorWorkspaceForPage(
  sql: Sql,
  pageRow: Row,
  candidateWorkspaceId: string,
): Promise<boolean> {
  const workspaceId = String(pageRow.workspace_id);
  if (workspaceId === candidateWorkspaceId) return true;

  const chain: string[] = [];
  const seen = new Set<string>();
  let current: Row | undefined = pageRow;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && current; hop += 1) {
    if (current.deleted_at) return false;
    const currentId = String(current.id);
    if (seen.has(currentId)) break;
    seen.add(currentId);
    chain.push(currentId);

    let nextId: string | null = current.parent_id ? String(current.parent_id) : null;
    if (!nextId && current.database_id) {
      const [dbRow]: Row[] = await sql.query(
        "SELECT page_id FROM databases WHERE id=$1 AND workspace_id=$2",
        [String(current.database_id), workspaceId],
      );
      nextId = dbRow?.page_id ? String(dbRow.page_id) : null;
    }
    if (!nextId) break;
    const [parentRow]: Row[] = await sql.query(
      "SELECT * FROM pages WHERE id=$1 AND workspace_id=$2",
      [nextId, workspaceId],
    );
    current = parentRow;
  }

  if (!chain.length) return false;
  const slots = chain.map((_, index) => `$${index + 2}`).join(",");
  const rows = await sql.query(
    `SELECT 1 FROM page_shares ps
     JOIN memberships m ON m.user_id = ps.user_id
     WHERE m.workspace_id=$1 AND ps.role='editor' AND ps.page_id IN (${slots})
     LIMIT 1`,
    [candidateWorkspaceId, ...chain],
  );
  return rows.length > 0;
}

/**
 * Checks whether `actor` may read a file stored in `fileWorkspaceId` via a
 * shared page (either in a media block or in a `files` database cell), including
 * files uploaded by a shared-page editor into the owner's page.
 */
export async function actorHasFileAccess(
  sql: Sql,
  actor: Actor,
  fileId: string,
  fileWorkspaceId: string,
): Promise<boolean> {
  if (actor.workspaceId === fileWorkspaceId) return true;

  const ownPages = await sql.query(
    "SELECT * FROM pages WHERE workspace_id=$1 AND deleted_at IS NULL AND content LIKE $2",
    [actor.workspaceId, `%${fileId}%`],
  );
  for (const row of ownPages) {
    try {
      const blocks = JSON.parse(String(row.content)) as DocumentBlock[];
      if (extractBlockFileIds(blocks).includes(fileId) && await isEditorWorkspaceForPage(sql, row, fileWorkspaceId)) {
        return true;
      }
    } catch { /* ignore */ }
  }

  const ownDbs = await sql.query(
    "SELECT id, page_id FROM databases WHERE workspace_id=$1",
    [actor.workspaceId],
  );
  for (const db of ownDbs) {
    if (!(await databaseReferencesFile(sql, String(db.id), fileId))) continue;
    const [ownerPage]: Row[] = await sql.query(
      "SELECT * FROM pages WHERE id=$1 AND workspace_id=$2 AND deleted_at IS NULL",
      [String(db.page_id), actor.workspaceId],
    );
    if (ownerPage && await isEditorWorkspaceForPage(sql, ownerPage, fileWorkspaceId)) {
      return true;
    }
  }

  const { pages, databaseIds } = await listAccessibleForeignPages(sql, actor.userId, actor.workspaceId);
  for (const entry of pages) {
    try {
      const blocks = JSON.parse(String(entry.row.content)) as DocumentBlock[];
      if (extractBlockFileIds(blocks).includes(fileId) && await isEditorWorkspaceForPage(sql, entry.row, fileWorkspaceId)) {
        return true;
      }
    } catch { /* ignore */ }
  }
  for (const dbId of databaseIds) {
    if (!(await databaseReferencesFile(sql, dbId, fileId))) continue;
    const [db] = await sql.query("SELECT workspace_id, page_id FROM databases WHERE id=$1", [dbId]);
    if (!db) continue;
    const [ownerPage]: Row[] = await sql.query(
      "SELECT * FROM pages WHERE id=$1 AND workspace_id=$2 AND deleted_at IS NULL",
      [String(db.page_id), String(db.workspace_id)],
    );
    if (ownerPage && await isEditorWorkspaceForPage(sql, ownerPage, fileWorkspaceId)) {
      return true;
    }
  }
  return false;
}

function toSharedSummary(row: Row, role: ShareRole, ownerName?: string): PageSummary {
  let blocks: DocumentBlock[] = [];
  try { blocks = JSON.parse(String(row.content)) as DocumentBlock[]; } catch { blocks = []; }
  return {
    id: String(row.id),
    parentId: row.parent_id ? String(row.parent_id) : null,
    title: String(row.title),
    icon: row.icon as PageIcon,
    favorite: false,
    revision: Number(row.revision),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    deletedAt: row.deleted_at ? String(row.deleted_at) : null,
    wordCount: wordCount(blocks),
    position: Number(row.position ?? 0),
    shared: true,
    access: role,
    ...(ownerName ? { ownerName } : {}),
  };
}

export class ShareService {
  constructor(
    private readonly database: Database,
    private readonly files?: Pick<FileStore, "serveById">,
  ) {}

  private async assertOwnerPage(sql: Sql, actor: Actor, pageId: string): Promise<Row> {
    const result = await resolvePageAccess(sql, actor, pageId);
    if (!result.access.inWorkspace || !result.access.canShare) {
      // Only workspace editors/owners can inspect or manage share settings.
      throw new AppError(result.access.inWorkspace ? 403 : 404, result.access.inWorkspace ? "forbidden" : "not_found", result.access.inWorkspace ? "You do not have permission to manage sharing for this page." : "This page is unavailable.");
    }
    return result.row;
  }

  private async buildShareState(sql: Sql, actor: Actor, pageId: string): Promise<PageShareState> {
    const shareRows = await sql.query(
      `SELECT ps.user_id, ps.role, ps.created_at, u.display_name,
              (SELECT a.email FROM accounts a WHERE a.user_id = ps.user_id AND a.disabled_at IS NULL ORDER BY a.created_at LIMIT 1) AS email
       FROM page_shares ps
       JOIN users u ON u.id = ps.user_id
       WHERE ps.page_id=$1
       ORDER BY ps.created_at, ps.user_id`,
      [pageId],
    );

    const users: PageShareUser[] = shareRows.map((row) => ({
      userId: String(row.user_id),
      email: row.email ? String(row.email) : "",
      displayName: String(row.display_name || row.email || "User"),
      role: String(row.role) === "editor" ? "editor" : "viewer",
      createdAt: String(row.created_at),
    }));

    const sharedUserIds = new Set(users.map((entry) => entry.userId));
    const memberRows = await sql.query("SELECT user_id FROM memberships WHERE workspace_id=$1", [actor.workspaceId]);
    const memberIds = new Set(memberRows.map((row) => String(row.user_id)));

    const accountRows = await sql.query(
      `SELECT a.user_id, a.email, u.display_name
       FROM accounts a
       JOIN users u ON u.id = a.user_id
       WHERE a.disabled_at IS NULL
       ORDER BY a.email, a.created_at`,
    );
    const seenAvailable = new Set<string>();
    const availableUsers: AvailableUser[] = [];
    for (const row of accountRows) {
      const userId = String(row.user_id);
      if (userId === actor.userId || memberIds.has(userId) || sharedUserIds.has(userId) || seenAvailable.has(userId)) {
        continue;
      }
      seenAvailable.add(userId);
      const email = String(row.email);
      const displayName = String(row.display_name || email);
      availableUsers.push({ userId, email, displayName });
    }

    const [pub] = await sql.query(
      "SELECT token, revoked_at FROM public_shares WHERE page_id=$1",
      [pageId],
    );
    const enabled = Boolean(pub && pub.revoked_at === null);
    const token = enabled ? String(pub.token) : null;

    return {
      pageId,
      users,
      availableUsers,
      publicLink: {
        enabled,
        token,
        path: token ? publicPagePath(token) : null,
      },
    };
  }

  listForPage(actor: Actor, pageId: string): Promise<PageShareState> {
    return this.database.transaction(async (sql) => {
      await this.assertOwnerPage(sql, actor, pageId);
      return this.buildShareState(sql, actor, pageId);
    });
  }

  shareWithUser(actor: Actor, pageId: string, input: unknown): Promise<PageShareState> {
    const data = shareUserInputSchema.parse(input);
    const email = data.email.trim().toLowerCase();
    return this.database.transaction(async (sql) => {
      await this.assertOwnerPage(sql, actor, pageId);
      const [target] = await sql.query(
        "SELECT user_id, email FROM accounts WHERE LOWER(email)=$1 AND disabled_at IS NULL ORDER BY created_at LIMIT 1",
        [email],
      );
      if (!target) {
        throw new AppError(404, "user_not_found", "No active Raspberry user exists with that email.");
      }
      const targetUserId = String(target.user_id);
      if (targetUserId === actor.userId) {
        throw new AppError(400, "cannot_share_self", "You already own this page.");
      }
      const [member] = await sql.query(
        "SELECT 1 FROM memberships WHERE user_id=$1 AND workspace_id=$2",
        [targetUserId, actor.workspaceId],
      );
      if (member) {
        throw new AppError(400, "already_member", "That user already has access to this workspace.");
      }
      const now = new Date().toISOString();
      await sql.query(
        "INSERT INTO page_shares(page_id, user_id, role, created_by, created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(page_id, user_id) DO UPDATE SET role=excluded.role",
        [pageId, targetUserId, data.role, actor.userId, now],
      );
      return this.buildShareState(sql, actor, pageId);
    });
  }

  unshareWithUser(actor: Actor, pageId: string, targetUserId: string): Promise<PageShareState> {
    z.string().uuid().parse(targetUserId);
    return this.database.transaction(async (sql) => {
      await this.assertOwnerPage(sql, actor, pageId);
      await sql.query("DELETE FROM page_shares WHERE page_id=$1 AND user_id=$2", [pageId, targetUserId]);
      return this.buildShareState(sql, actor, pageId);
    });
  }

  setPublicShare(actor: Actor, pageId: string, input: unknown): Promise<PageShareState> {
    const data = publicShareInputSchema.parse(input);
    return this.database.transaction(async (sql) => {
      await this.assertOwnerPage(sql, actor, pageId);
      const now = new Date().toISOString();
      const [existing] = await sql.query("SELECT token, revoked_at FROM public_shares WHERE page_id=$1", [pageId]);

      if (!data.enabled) {
        if (existing && existing.revoked_at === null) {
          await sql.query("UPDATE public_shares SET revoked_at=$1 WHERE page_id=$2", [now, pageId]);
        }
        return this.buildShareState(sql, actor, pageId);
      }

      if (existing && existing.revoked_at === null && !data.regenerate) {
        return this.buildShareState(sql, actor, pageId);
      }

      // Enabling after revoke or resetting always mints a brand-new token so old links stay dead.
      const token = newShareToken();
      await sql.query(
        "INSERT INTO public_shares(page_id, token, created_by, created_at, revoked_at) VALUES($1,$2,$3,$4,NULL) ON CONFLICT(page_id) DO UPDATE SET token=excluded.token, created_by=excluded.created_by, created_at=excluded.created_at, revoked_at=NULL",
        [pageId, token, actor.userId, now],
      );
      return this.buildShareState(sql, actor, pageId);
    });
  }

  listSharedWithActor(actor: Actor, query = ""): Promise<PageSummary[]> {
    return this.database.transaction(async (sql) => {
      await access(sql, actor);
      const { pages } = await listAccessibleForeignPages(sql, actor.userId, actor.workspaceId);
      const needle = query.trim().toLowerCase();
      return pages
        .filter((entry) => entry.row.database_id == null)
        .filter((entry) => {
          if (!needle) return true;
          const title = String(entry.row.title ?? "").toLowerCase();
          const plain = String(entry.row.plain_text ?? "").toLowerCase();
          return title.includes(needle) || plain.includes(needle);
        })
        .map((entry) => toSharedSummary(entry.row, entry.role, entry.ownerName));
    });
  }

  private async findPublicRow(sql: Sql, token: string): Promise<Row> {
    if (!isValidShareToken(token)) throw new AppError(404, "not_found", "This shared page is unavailable.");
    const [row] = await sql.query(
      `SELECT p.*
       FROM public_shares ps
       JOIN pages p ON p.id = ps.page_id
       WHERE ps.token=$1 AND ps.revoked_at IS NULL AND p.deleted_at IS NULL`,
      [token],
    );
    if (!row) throw new AppError(404, "not_found", "This shared page is unavailable.");
    return row;
  }

  getPublicPage(token: string): Promise<PublicPagePayload> {
    return this.database.transaction(async (sql) => {
      const row = await this.findPublicRow(sql, token);
      const workspaceId = String(row.workspace_id);
      let blocks: DocumentBlock[] = [];
      try {
        const parsed = documentSchema.safeParse(JSON.parse(String(row.content)));
        blocks = parsed.success ? parsed.data : (JSON.parse(String(row.content)) as DocumentBlock[]);
      } catch { blocks = []; }

      const dbIds = extractDatabaseIds(blocks);
      const databases: Record<string, DatabasePayload> = {};
      for (const dbId of dbIds) {
        const [dbRow] = await sql.query("SELECT * FROM databases WHERE id=$1 AND workspace_id=$2", [dbId, workspaceId]);
        if (dbRow) databases[dbId] = await readDatabasePayload(sql, dbRow);
      }

      const content = rewritePublicFileUrls(blocks, token);
      return {
        page: {
          id: String(row.id),
          title: String(row.title),
          icon: row.icon as PageIcon,
          content,
          updatedAt: String(row.updated_at),
          wordCount: wordCount(blocks),
        },
        databases,
      };
    });
  }

  async servePublicFile(token: string, fileId: string, rangeHeader: string | null, download = false): Promise<Response> {
    if (!UUID_RE.test(fileId)) throw new AppError(404, "not_found", "That file is no longer available.");
    const authorized = await this.database.transaction(async (sql) => {
      const row = await this.findPublicRow(sql, token);
      const workspaceId = String(row.workspace_id);
      let blocks: DocumentBlock[] = [];
      try { blocks = JSON.parse(String(row.content)) as DocumentBlock[]; } catch { blocks = []; }
      if (extractBlockFileIds(blocks).includes(fileId)) return true;

      for (const dbId of extractDatabaseIds(blocks)) {
        const [dbRow] = await sql.query("SELECT id FROM databases WHERE id=$1 AND workspace_id=$2", [dbId, workspaceId]);
        if (dbRow && await databaseReferencesFile(sql, dbId, fileId)) return true;
      }
      return false;
    });
    if (!authorized) throw new AppError(404, "not_found", "That file is no longer available.");
    if (!this.files) throw new AppError(500, "internal_error", "File store is unavailable.");
    return this.files.serveById(fileId, rangeHeader, download);
  }
}
