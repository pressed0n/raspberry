import {
  configSchemas,
  defaultViewConfig,
  propertyTypeSchema,
  titlePropertyMetaSchema,
  titlePropertyWith,
  viewConfigSchema,
  viewTypeSchema,
  type CellValue,
  type DatabasePayload,
  type PropertyDef,
  type PropertyType,
  type RowDef,
  type TitlePropertyMeta,
  type ViewDef,
  type ViewType,
} from "../lib/database/types";
import { applyFormulas } from "../lib/database/formula";
import type { Sql } from "./database";

type Row = Record<string, unknown>;

export function dbText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

/* Config is JSON written by whatever build was current at the time. Reading it through
   the type's schema and falling back to that type's defaults means a config an older
   build cannot parse degrades to "no settings" instead of making the database
   unopenable — the alternative is a 500 that loses the table because one column had an
   unrecognised key. Unknown keys are merged back in so a newer build's settings survive
   a round trip through this one. */
export function readPropertyConfig(type: PropertyType, raw: unknown): Record<string, unknown> {
  let stored: Record<string, unknown> = {};
  try {
    const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed as Record<string, unknown>;
  } catch { stored = {}; }
  const known = configSchemas[type].safeParse(stored);
  return { ...stored, ...(known.success ? (known.data as Record<string, unknown>) : {}) };
}

export function readViewConfig(raw: unknown): ViewDef["config"] {
  let stored: Record<string, unknown> = {};
  try {
    const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed as Record<string, unknown>;
  } catch { stored = {}; }
  const known = viewConfigSchema.safeParse(stored);
  return known.success ? known.data : { ...defaultViewConfig };
}

export function mapProperty(row: Row): PropertyDef {
  const type = propertyTypeSchema.catch("text").parse(row.type) as PropertyType;
  const icon = dbText(row.icon);
  return {
    id: dbText(row.id),
    name: dbText(row.name),
    type,
    config: readPropertyConfig(type, row.config),
    position: Number(row.position ?? 0),
    /* Absent rather than "" so the editor's type default applies. */
    ...(icon ? { icon } : {}),
  };
}

/** The primary property's name and icon, as stored on the database row. */
export function mapTitleMeta(raw: unknown): TitlePropertyMeta {
  let stored: Record<string, unknown> = {};
  try {
    const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed as Record<string, unknown>;
  } catch { stored = {}; }
  const known = titlePropertyMetaSchema.safeParse(stored);
  return known.success ? known.data : {};
}

export function mapView(row: Row): ViewDef {
  const type = viewTypeSchema.catch("table").parse(row.type) as ViewType;
  return { id: dbText(row.id), name: dbText(row.name), type, config: readViewConfig(row.config), position: Number(row.position ?? 0) };
}

async function readRows(sql: Sql, databaseId: string): Promise<RowDef[]> {
  const pages = await sql.query(
    "SELECT id,title,icon,position,created_at,updated_at FROM pages WHERE database_id=$1 AND deleted_at IS NULL ORDER BY position,created_at,id",
    [databaseId],
  );
  if (!pages.length) return [];
  const cells = await sql.query(
    "SELECT c.row_id,c.property_id,c.value FROM database_cells c JOIN pages p ON p.id=c.row_id WHERE p.database_id=$1",
    [databaseId],
  );
  const byRow = new Map<string, Record<string, CellValue>>();
  for (const cell of cells) {
    const rowId = dbText(cell.row_id);
    const bucket = byRow.get(rowId) ?? {};
    try { bucket[dbText(cell.property_id)] = JSON.parse(dbText(cell.value)) as CellValue; } catch { /* a corrupt cell reads as empty */ }
    byRow.set(rowId, bucket);
  }
  return pages.map((item) => ({
    id: dbText(item.id),
    title: dbText(item.title),
    icon: dbText(item.icon),
    cells: byRow.get(dbText(item.id)) ?? {},
    createdAt: dbText(item.created_at),
    updatedAt: dbText(item.updated_at),
    position: Number(item.position ?? 0),
  }));
}

export async function readDatabasePayload(sql: Sql, row: Row): Promise<DatabasePayload> {
  const id = dbText(row.id);
  const properties = (await sql.query("SELECT * FROM database_properties WHERE database_id=$1 ORDER BY position,created_at,id", [id])).map(mapProperty);
  const views = (await sql.query("SELECT * FROM database_views WHERE database_id=$1 ORDER BY position,created_at,id", [id])).map(mapView);
  const rows = applyFormulas(properties, await readRows(sql, id));
  return {
    id,
    pageId: row.page_id ? dbText(row.page_id) : null,
    title: dbText(row.title),
    icon: dbText(row.icon) || "database",
    revision: Number(row.revision ?? 1),
    titleProperty: titlePropertyWith(mapTitleMeta(row.title_property)),
    properties,
    views: views.length ? views : [{
      id: "", name: "Table", type: "table", position: 0, config: { ...defaultViewConfig },
    }],
    rows,
    createdAt: dbText(row.created_at),
    updatedAt: dbText(row.updated_at),
  };
}
