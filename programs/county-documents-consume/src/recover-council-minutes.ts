import { realpath, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { Database } from "bun:sqlite";
import { Engine } from "./engine";
import { createHash } from "node:crypto";
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
// One captured original, one selection. Not a downloader or a generic import CLI.
const hash = "17d0c295314fa75ce59e5548addcd6ddef2bbd012fb68f5bbe1f7c19cc5b19d6";
const source = "austin-council-archives";
const url = "https://services.austintexas.gov/edims/document.cfm?id=436739";
const rootArg = process.argv[2];
if (process.argv.length !== 3 || !rootArg || !rootArg.startsWith("/"))
  throw Error("one absolute private canonical root required");
const root = await realpath(rootArg);
// The operator must explicitly approve the same canonical archive supplied here.
// No workstation-specific path is implicitly authorized.
const approvedRoot = process.env.ATX_COUNCIL_RECOVERY_ROOT;
if (!approvedRoot || root !== resolve(rootArg) || root !== approvedRoot)
  throw Error("root outside explicitly approved recovery scope");
globalThis.fetch = (() => {
  throw Error("recovery forbids HTTP");
}) as unknown as typeof fetch;
const bytes = await readFile(join(root, hash + ".candidate"));
if (bytes.length !== 2560195 || sha(bytes) !== hash)
  throw Error("captured original mismatch");
const db = new Database(join(root, "documents.sqlite"), { readonly: true });
const attempts = db
  .query<{ id: string; headers: string }, [string, string, string]>(
    `SELECT a.id,a.headers FROM attempts a JOIN runs r ON r.id=a.run JOIN representations p ON p.attempt=a.id WHERE r.source=? AND a.url=? AND a.kind='pdf' AND a.status=200 AND a.ended IS NOT NULL AND a.error IS NULL AND r.status='complete' AND r.error IS NULL AND p.decoded_hash=?`,
  )
  .all(source, url, hash);
db.close();
if (attempts.length !== 1)
  throw Error("unique original producing attempt required");
const engine = await Engine.open(root);
try {
  const selection = { limit: 1, url, date: "2024-08-14", role: "minutes" };
  const rows = engine.list(source, selection);
  if (rows.length !== 1)
    throw Error("unique exact selected observation required");
  const a = attempts[0]!;
  await engine.importPdf(
    rows[0]!.id,
    bytes,
    "application/pdf",
    "live-http",
    a.headers,
    a.id,
  );
  await engine.verify(source, selection);
  console.log(
    JSON.stringify({
      sha256: hash,
      source,
      url,
      date: selection.date,
      role: selection.role,
      verified: true,
      httpRequests: 0,
    }),
  );
} finally {
  await engine.close();
}
