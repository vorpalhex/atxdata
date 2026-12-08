import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config";
import { OriginalService } from "../src/original-service";
import { fixtureCatalog, originalEnv } from "./original-fixture";
const sha = "a".repeat(64),
  input = { document_id: `sha256:${sha}` };

test.each([
  "CREATE TABLE corpus_originals(corpus TEXT,sha256 TEXT)",
  "CREATE TABLE corpus_originals(corpus TEXT NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(corpus,sha256))",
])(
  "declared v1 but incompatible membership schema fails closed: %s",
  async (schema) => {
    const dir = mkdtempSync(join(tmpdir(), "original-schema-"));
    const path = join(dir, "catalog.sqlite");
    fixtureCatalog(path);
    const db = new Database(path);
    db.exec(
      `ALTER TABLE corpus_originals RENAME TO old_members; ${schema}; INSERT INTO corpus_originals SELECT * FROM old_members; DROP TABLE old_members;`,
    );
    db.close();
    const service = new OriginalService(config(originalEnv(path)));
    try {
      await expect(
        service.issue(input, "session", new AbortController().signal),
      ).rejects.toMatchObject({ code: "original_unavailable" });
    } finally {
      service.close();
      rmSync(dir, { recursive: true });
    }
  },
);

test.each(["request", "shutdown"])(
  "%s cancellation settles pending presign and releases original slot",
  async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "original-cancel-"));
    const path = join(dir, "catalog.sqlite");
    fixtureCatalog(path);
    const service = new OriginalService(
      config(originalEnv(path)),
      () => 0,
      () => new Promise(() => {}),
    );
    const controller = new AbortController();
    try {
      const pending = service
        .issue(input, "session", controller.signal)
        .catch((error) => error.code);
      if (mode === "request") controller.abort();
      else service.close();
      expect(
        await Promise.race([
          pending,
          new Promise((resolve) => setTimeout(() => resolve("unsettled"), 50)),
        ]),
      ).toBe("cancelled");
      expect(service.admission.stats().active).toBe(0);
      expect(service.admission.stats().admitted).toBe(1);
    } finally {
      service.close();
      rmSync(dir, { recursive: true });
    }
  },
);

test("reader rejects invalid IDs/corpora before admission; metadata explicitly has no original", async () => {
  const dir = mkdtempSync(join(tmpdir(), "original-input-"));
  const path = join(dir, "catalog.sqlite");
  fixtureCatalog(path);
  const service = new OriginalService(
    config({ ...originalEnv(path), MCP_ORIGINALS_SESSION_LIMIT: "100" }),
  );
  const signal = new AbortController().signal;
  try {
    for (const raw of [
      { document_id: `sha256:${sha}\n` },
      { document_id: sha },
      { document_id: `sha256:${sha.toUpperCase()}` },
      { ...input, corpus: "unknown" },
      { ...input, corpus: "__proto__" },
      { ...input, path: "/private/never-read" },
      { ...input, url: "https://never-fetch.invalid" },
    ]) {
      await expect(service.issue(raw, "session", signal)).rejects.toMatchObject(
        { code: "invalid_input" },
      );
    }
    expect(service.admission.stats().admitted).toBe(0);
    await expect(
      service.issue({ document_id: `metadata:${sha}` }, "session", signal),
    ).rejects.toMatchObject({ code: "no_original" });
    await expect(
      service.issue({ ...input, corpus: "other" }, "session", signal),
    ).rejects.toMatchObject({ code: "original_not_found" });
    await expect(
      service.issue(
        { document_id: `sha256:${"b".repeat(64)}` },
        "session",
        signal,
      ),
    ).rejects.toMatchObject({ code: "original_not_found" });
  } finally {
    service.close();
    rmSync(dir, { recursive: true });
  }
});

test.each([
  ["object_key", "originals/sha256/aa/elsewhere"],
  ["bucket", "private-bucket"],
  ["version_id", "null"],
  ["version_id", ""],
  ["version_id", "bad\r\nversion"],
  ["byte_length", -1],
  ["byte_length", 9007199254740992],
  ["byte_length", "1oops"],
  ["filename", "../secret.pdf"],
  ["filename", 'evil".pdf'],
  ["filename", "evil\r\nheader.pdf"],
  ["filename", "a".repeat(129)],
  ["filename", "trailing."],
  ["filename", "trailing-newline.pdf\n"],
  ["version_id", "version\n"],
  ["media_type", "text/html"],
  ["media_type", "application/pdf\r\nx: 1"],
  ["verified_at", "never"],
])(
  "malformed catalog %s=%s is sanitized and never presigned",
  async (column, value) => {
    const dir = mkdtempSync(join(tmpdir(), "original-row-"));
    const path = join(dir, "private-catalog.sqlite");
    fixtureCatalog(path);
    const db = new Database(path);
    db.query(`UPDATE originals SET ${column}=?`).run(value!);
    db.close();
    let called = false;
    const service = new OriginalService(
      config(originalEnv(path)),
      () => 0,
      async () => {
        called = true;
        throw new Error("private-provider-secret");
      },
    );
    try {
      await expect(
        service.issue(input, "session", new AbortController().signal),
      ).rejects.toMatchObject({
        code: "original_unavailable",
        message: "original_unavailable",
      });
      expect(called).toBe(false);
    } finally {
      service.close();
      rmSync(dir, { recursive: true });
    }
  },
);

test("read-only catalog never creates a missing DB, accepts chmod readonly and sees committed updates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "original-readonly-"));
  const path = join(dir, "catalog.sqlite");
  const service = new OriginalService(
    config({ ...originalEnv(path), MCP_ORIGINALS_SESSION_LIMIT: "10" }),
  );
  const signal = new AbortController().signal;
  try {
    await expect(service.issue(input, "session", signal)).rejects.toMatchObject(
      { code: "original_unavailable" },
    );
    expect(existsSync(path)).toBe(false);
    fixtureCatalog(path);
    chmodSync(path, 0o444);
    chmodSync(dir, 0o555);
    expect((await service.issue(input, "session", signal)).sha256).toBe(sha);
    expect(existsSync(path + "-wal")).toBe(false);
    expect(existsSync(path + "-shm")).toBe(false);
    chmodSync(dir, 0o755);
    chmodSync(path, 0o644);
    const db = new Database(path);
    db.query("UPDATE originals SET version_id=?").run("new-verified-version");
    db.close();
    const next = await service.issue(input, "session", signal);
    expect(new URL(next.download_url).searchParams.get("versionId")).toBe(
      "new-verified-version",
    );
  } finally {
    chmodSync(dir, 0o755);
    service.close();
    rmSync(dir, { recursive: true });
  }
});

test.each([
  "PRAGMA user_version=2",
  "PRAGMA journal_mode=WAL",
  "DROP TABLE corpus_originals",
])("schema failure %s is sanitized", async (sql) => {
  const dir = mkdtempSync(join(tmpdir(), "original-schema-"));
  const path = join(dir, "catalog.sqlite");
  fixtureCatalog(path);
  const db = new Database(path);
  db.exec(sql);
  db.close();
  const service = new OriginalService(config(originalEnv(path)));
  try {
    await expect(
      service.issue(input, "session", new AbortController().signal),
    ).rejects.toMatchObject({ code: "original_unavailable" });
  } finally {
    service.close();
    rmSync(dir, { recursive: true });
  }
});

test("original admission startup/session/global rolling limits, cancellation and signer errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "original-limits-"));
  const path = join(dir, "catalog.sqlite");
  fixtureCatalog(path);
  let now = 0;
  const service = new OriginalService(
    config({
      ...originalEnv(path),
      MCP_STARTUP_HOLD_MS: "100",
      MCP_ORIGINALS_SESSION_LIMIT: "1",
      MCP_ORIGINALS_GLOBAL_LIMIT: "2",
    }),
    () => now,
  );
  const signal = new AbortController().signal;
  try {
    await expect(service.issue(input, "a", signal)).rejects.toMatchObject({
      code: "startup_hold",
    });
    now = 100;
    await service.issue(input, "a", signal);
    await expect(service.issue(input, "a", signal)).rejects.toMatchObject({
      code: "session_rate",
    });
    await service.issue(input, "b", signal);
    await expect(service.issue(input, "c", signal)).rejects.toMatchObject({
      code: "global_rate",
    });
    now = 60100;
    await service.issue(input, "a", signal);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      service.issue(input, "a", cancelled.signal),
    ).rejects.toMatchObject({ code: "cancelled" });
    service.close();
    await expect(service.issue(input, "d", signal)).rejects.toMatchObject({
      code: "cancelled",
    });
  } finally {
    service.close();
    rmSync(dir, { recursive: true });
  }
});

test("provider error and deadline never leak implementation details", async () => {
  const dir = mkdtempSync(join(tmpdir(), "original-provider-"));
  const path = join(dir, "catalog.sqlite");
  fixtureCatalog(path);
  const signal = new AbortController().signal;
  const service = new OriginalService(
    config(originalEnv(path)),
    () => 0,
    async () => {
      throw new Error(`provider credential ${path}`);
    },
  );
  const deadline = new OriginalService(
    config({ ...originalEnv(path), MCP_TIMEOUT_MS: "10" }),
    () => 0,
    () => new Promise(() => {}),
  );
  try {
    await expect(service.issue(input, "a", signal)).rejects.toMatchObject({
      message: "original_unavailable",
    });
    await expect(deadline.issue(input, "a", signal)).rejects.toMatchObject({
      message: "cancelled",
    });
    expect(service.admission.stats().active).toBe(0);
    expect(deadline.admission.stats().active).toBe(0);
  } finally {
    service.close();
    deadline.close();
    rmSync(dir, { recursive: true });
  }
});

test("actual exclusive SQLite writer contention fails fast without blocking Bun for a busy timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "original-contention-"));
  const path = join(dir, "catalog.sqlite");
  fixtureCatalog(path);
  const writer = new Database(path);
  writer.exec("BEGIN EXCLUSIVE");
  const service = new OriginalService(
    config({ ...originalEnv(path), MCP_TIMEOUT_MS: "10" }),
  );
  const signal = new AbortController().signal;
  try {
    const start = performance.now();
    const pending = service.issue(input, "session", signal);
    const synchronousMs = performance.now() - start;
    await expect(pending).rejects.toMatchObject({
      code: "original_unavailable",
      message: "original_unavailable",
    });
    expect(synchronousMs).toBeLessThan(100);
    expect(service.admission.stats()).toMatchObject({ admitted: 1, active: 0 });
    writer.exec("ROLLBACK");
    expect((await service.issue(input, "session", signal)).sha256).toBe(sha);
  } finally {
    writer.close();
    service.close();
    rmSync(dir, { recursive: true });
  }
});
