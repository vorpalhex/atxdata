import { Database } from "bun:sqlite";
import { SearchError } from "./admission";
import type { OriginalsConfig } from "./original-config";
import { objectKey, originalRow } from "./original";
const columns = {
  originals: [
    "sha256:TEXT:1",
    "object_key:TEXT:0",
    "bucket:TEXT:0",
    "version_id:TEXT:0",
    "byte_length:INTEGER:0",
    "media_type:TEXT:0",
    "filename:TEXT:0",
    "verified_at:TEXT:0",
  ],
  corpus_originals: ["corpus:TEXT:1", "sha256:TEXT:2"],
};
function checkColumns(db: Database, table: keyof typeof columns) {
  // table_info hides generated columns, which must not evade the schema signature.
  const rows = db.query(`PRAGMA table_xinfo(${table})`).all() as {
    name: string;
    type: string;
    pk: number;
  }[];
  const signature = rows.map((row) => `${row.name}:${row.type}:${row.pk}`);
  if (JSON.stringify(signature) !== JSON.stringify(columns[table]))
    throw new Error();
}
export function validateOriginalCatalogSchema(db: Database) {
  const version = db.query("PRAGMA user_version").get() as {
    user_version: number;
  };
  const journal = db.query("PRAGMA journal_mode").get() as {
    journal_mode: string;
  };
  if (version.user_version !== 1 || journal.journal_mode !== "delete")
    throw new Error();
  const tables = db
    .query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('originals','corpus_originals')",
    )
    .all();
  if (tables.length !== 2) throw new Error();
  checkColumns(db, "originals");
  checkColumns(db, "corpus_originals");
  const foreignKeys = db
    .query("PRAGMA foreign_key_list(corpus_originals)")
    .all() as { table: string; from: string; to: string }[];
  const signature = foreignKeys.map(
    (row) => `${row.table}:${row.from}:${row.to}`,
  );
  if (JSON.stringify(signature) !== '["originals:sha256:sha256"]')
    throw new Error();
}
export function lookupOriginal(
  c: OriginalsConfig,
  corpus: string,
  sha: string,
) {
  // Never immutable=1: writers commit in place. Fresh short-lived read-only handles
  // see subsequent commits and do not require WAL/SHM files on read-only mounts.
  const db = new Database(c.catalog, { readonly: true, strict: true });
  try {
    // SQLite calls are synchronous on Bun's event loop. Never wait on a writer:
    // a contended lookup fails closed; the client can retry after publication.
    db.exec("PRAGMA busy_timeout=0; PRAGMA query_only=ON;");
    validateOriginalCatalogSchema(db);
    const raw = db
      .query(
        "SELECT o.* FROM originals o JOIN corpus_originals c ON c.sha256=o.sha256 WHERE c.corpus=? AND o.sha256=?",
      )
      .get(corpus, sha);
    if (!raw) throw new SearchError("original_not_found");
    const row = originalRow.parse(raw);
    if (
      row.sha256 !== sha ||
      row.object_key !== objectKey(sha) ||
      row.bucket !== c.bucket
    )
      throw new Error();
    return row;
  } finally {
    db.close();
  }
}
