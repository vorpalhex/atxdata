import { Database } from "bun:sqlite";
export const sha = "a".repeat(64);
export const input = { document_id: `sha256:${sha}` };
export function fixtureCatalog(path: string) {
  const db = new Database(path, { create: true });
  db.exec(`CREATE TABLE originals (sha256 TEXT PRIMARY KEY, object_key TEXT NOT NULL, bucket TEXT NOT NULL, version_id TEXT NOT NULL, byte_length INTEGER NOT NULL, media_type TEXT NOT NULL, filename TEXT NOT NULL, verified_at TEXT NOT NULL);
CREATE TABLE corpus_originals (corpus TEXT NOT NULL, sha256 TEXT NOT NULL REFERENCES originals(sha256), PRIMARY KEY(corpus,sha256)); PRAGMA user_version=1;`);
  db.query("INSERT INTO originals VALUES (?,?,?,?,?,?,?,?)").run(
    sha,
    `originals/sha256/aa/${sha}`,
    "fixture-bucket",
    "fixture-version",
    123,
    "application/pdf",
    "test.pdf",
    "2026-01-01T00:00:00+00:00",
  );
  db.query("INSERT INTO corpus_originals VALUES (?,?)").run("public", sha);
  db.close();
}
export function originalEnv(path: string) {
  return {
    MCP_PUBLIC_ALIASES: "public=atx_documents,other=other_documents",
    MCP_STARTUP_HOLD_MS: "0",
    MCP_TEST_ALLOW_SHORT_HOLD: "1",
    MCP_ORIGINALS_ENABLED: "1",
    MCP_ORIGINALS_CATALOG: path,
    MCP_ORIGINALS_ENDPOINT: "http://127.0.0.1:55000",
    MCP_ORIGINALS_ALLOW_INSECURE_TEST: "1",
    MCP_ORIGINALS_PATH_STYLE: "1",
    MCP_ORIGINALS_REGION: "us-east-1",
    MCP_ORIGINALS_BUCKET: "fixture-bucket",
    MCP_ORIGINALS_ACCESS_KEY_ID: "fixture-read-only-id",
    MCP_ORIGINALS_SECRET_ACCESS_KEY: "fixture-read-only-secret",
    MCP_ORIGINALS_SESSION_LIMIT: "2",
  };
}
