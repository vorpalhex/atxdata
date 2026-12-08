import { Database } from "bun:sqlite";
import { createReadStream } from "node:fs";
import { z } from "zod";
import type { OriginalsConfig } from "./original-config";
import {
  captureOriginal,
  captureProjectionDDL,
  validateCaptureProjectionSchema,
} from "./capture-projection";
import {
  lookupOriginal,
  validateOriginalCatalogSchema,
} from "./original-catalog";
const recordSchema = z
  .strictObject({
    derived_document_id: z.string().regex(/^metadata:[a-f0-9]{64}$/),
    ...captureOriginal.shape,
  })
  .refine(
    (r) =>
      captureOriginal.safeParse({
        original_document_id: r.original_document_id,
        source_key: r.source_key,
        source_row_id: r.source_row_id,
        asset: r.asset,
        snapshot: r.snapshot,
      }).success,
  );

// Operator-only, offline import. Never called by an MCP request. Run only while
// the publisher is stopped; one transaction leaves old mappings intact on error.
export async function importCaptureProjections(
  options: OriginalsConfig,
  corpus: string,
  input: string,
): Promise<number> {
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(corpus)) throw new Error("invalid corpus");
  const db = new Database(options.catalog, {
    readwrite: true,
    create: false,
    strict: true,
  });
  let count = 0;
  try {
    db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;");
    // Validate the locked writer handle even when there are no mapping records.
    validateOriginalCatalogSchema(db);
    if (!validateCaptureProjectionSchema(db)) db.exec(captureProjectionDDL);
    db.query("DELETE FROM capture_projections WHERE corpus=?").run(corpus);
    const insert = db.query(
      "INSERT INTO capture_projections (corpus,derived_document_id,source_key,original_document_id,source_row_id,asset,snapshot) VALUES (?,?,?,?,?,?,?)",
    );
    const verified = new Set<string>();
    const add = (line: string) => {
      if (!line || Buffer.byteLength(line) > 16384)
        throw new Error("invalid mapping line");
      const r = recordSchema.parse(JSON.parse(line));
      if (!verified.has(r.original_document_id)) {
        lookupOriginal(options, corpus, r.original_document_id.slice(7));
        verified.add(r.original_document_id);
        if (verified.size > 10000) throw new Error("too many captures");
      }
      insert.run(
        corpus,
        r.derived_document_id,
        r.source_key,
        r.original_document_id,
        r.source_row_id,
        r.asset,
        r.snapshot,
      );
      count++;
    };
    let pending = "";
    for await (const chunk of createReadStream(input, {
      encoding: "utf8",
      highWaterMark: 8192,
    })) {
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        add(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
      }
      if (Buffer.byteLength(pending) > 16384)
        throw new Error("mapping line too long");
    }
    if (pending) add(pending);
    const overflow = db
      .query(
        "SELECT 1 FROM capture_projections WHERE corpus=? GROUP BY derived_document_id HAVING count(*)>4 LIMIT 1",
      )
      .get(corpus);
    if (overflow) throw new Error("too many locators");
    db.exec("COMMIT");
    return count;
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}
