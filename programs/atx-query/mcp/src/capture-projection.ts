import { Database } from "bun:sqlite";
import { z } from "zod";
import { SearchError } from "./admission";
import type { OriginalsConfig } from "./original-config";
import { lookupOriginal } from "./original-catalog";

// A locator in unchanged Socrata capture bytes, never a synthetic file.
export const captureOriginal = z
  .strictObject({
    original_document_id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    source_key: z.string().max(256),
    source_row_id: z.string().regex(/^row-[a-z0-9_.~-]{1,128}$/),
    asset: z.string().regex(/^[a-z0-9]{4}-[a-z0-9]{4}$/),
    snapshot: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
  })
  .refine(
    (row) =>
      row.source_key ===
      `socrata:${row.asset}:${row.snapshot}:${row.source_row_id}`,
  );
export const captureOriginals = z.array(captureOriginal).max(4).optional();
export const captureProjectionDDL = `CREATE TABLE capture_projections (
  corpus TEXT NOT NULL, derived_document_id TEXT NOT NULL, source_key TEXT NOT NULL,
  original_document_id TEXT NOT NULL, source_row_id TEXT NOT NULL, asset TEXT NOT NULL,
  snapshot TEXT NOT NULL, PRIMARY KEY(corpus,derived_document_id,source_key))`;

// Optional for v1 catalogs; if present its exact writer/reader signature is required.
export function validateCaptureProjectionSchema(db: Database): boolean {
  const table = db
    .query("SELECT type FROM sqlite_master WHERE name='capture_projections'")
    .get() as { type: string } | null;
  if (!table) return false;
  if (table.type !== "table") throw new Error();
  const columns = db.query("PRAGMA table_xinfo(capture_projections)").all() as {
    name: string;
    type: string;
    pk: number;
    notnull: number;
  }[];
  const expected = [
    "corpus:TEXT:1:1",
    "derived_document_id:TEXT:2:1",
    "source_key:TEXT:3:1",
    "original_document_id:TEXT:0:1",
    "source_row_id:TEXT:0:1",
    "asset:TEXT:0:1",
    "snapshot:TEXT:0:1",
  ];
  if (
    JSON.stringify(
      columns.map((r) => `${r.name}:${r.type}:${r.pk}:${r.notnull}`),
    ) !== JSON.stringify(expected)
  )
    throw new Error();
  return true;
}

export function projectCaptures<T extends { document_id: string }>(
  rows: T[],
  options: OriginalsConfig | undefined,
  corpus: string,
): (T & { capture_originals?: z.infer<typeof captureOriginal>[] })[] {
  if (!options || !rows.some((row) => row.document_id.startsWith("metadata:")))
    return rows;
  let db: Database | undefined;
  try {
    db = new Database(options.catalog, { readonly: true, strict: true });
    db.exec("PRAGMA busy_timeout=0; PRAGMA query_only=ON;");
    if (!validateCaptureProjectionSchema(db)) return rows;
    const query = db.query(
      "SELECT original_document_id,source_key,source_row_id,asset,snapshot FROM capture_projections WHERE corpus=? AND derived_document_id=? ORDER BY source_key LIMIT 5",
    );
    const cache = new Map<string, z.infer<typeof captureOriginal>[]>();
    return rows.map((row) => {
      if (!/^metadata:[a-f0-9]{64}$/.test(row.document_id)) return row;
      let captures = cache.get(row.document_id);
      if (!captures) {
        captures = z
          .array(captureOriginal)
          .max(4)
          .parse(query.all(corpus, row.document_id));
        for (const capture of captures)
          lookupOriginal(
            options,
            corpus,
            capture.original_document_id.slice(7),
          );
        cache.set(row.document_id, captures);
      }
      return captures.length ? { ...row, capture_originals: captures } : row;
    });
  } catch {
    throw new SearchError("original_unavailable");
  } finally {
    db?.close();
  }
}
