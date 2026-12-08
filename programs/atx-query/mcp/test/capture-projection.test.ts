import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config } from "../src/config";
import { SearchService } from "../src/service";
import { importCaptureProjections } from "../src/capture-import";
import { writeFileSync } from "node:fs";
import {
  captureOriginal,
  captureProjectionDDL,
} from "../src/capture-projection";
import { fixtureCatalog, originalEnv, sha } from "./original-fixture";

test("Socrata tilde row IDs are preserved exactly", () => {
  const source_row_id = "row-3ktm~6bvh~hqkm";
  const row = {
    ...mapping,
    source_row_id,
    source_key: `socrata:${mapping.asset}:${mapping.snapshot}:${source_row_id}`,
  };
  expect(captureOriginal.parse(row)).toEqual(row);
});

const document_id = `metadata:${"b".repeat(64)}`;
const mapping = {
  original_document_id: `sha256:${sha}`,
  source_key:
    "socrata:abcd-1234:12345678-1234-1234-1234-123456789abc:row-abcd_1234.efgh",
  source_row_id: "row-abcd_1234.efgh",
  asset: "abcd-1234",
  snapshot: "12345678-1234-1234-1234-123456789abc",
};
const source = {
  document_id,
  title: "Row",
  body: "water",
  source_url: "",
  kind: "spending",
  meeting_dates: [],
  page: 0,
  chunk_index: 0,
};
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "capture-projection-"));
  const path = join(dir, "catalog.sqlite");
  fixtureCatalog(path);
  const db = new Database(path);
  db.exec(`CREATE TABLE capture_projections (
    corpus TEXT NOT NULL, derived_document_id TEXT NOT NULL, source_key TEXT NOT NULL,
    original_document_id TEXT NOT NULL, source_row_id TEXT NOT NULL, asset TEXT NOT NULL,
    snapshot TEXT NOT NULL, PRIMARY KEY(corpus,derived_document_id,source_key));`);
  db.query("INSERT INTO capture_projections VALUES (?,?,?,?,?,?,?)").run(
    "public",
    document_id,
    mapping.source_key,
    mapping.original_document_id,
    mapping.source_row_id,
    mapping.asset,
    mapping.snapshot,
  );
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        hits: { hits: [{ _id: "1", _score: 1, _source: source }] },
      }),
  });
  const service = new SearchService(
    config({ ...originalEnv(path), MANTICORE_URL: upstream.url.origin }),
  );
  return {
    path,
    backendUrl: upstream.url.origin,
    db,
    service,
    close() {
      service.close();
      upstream.stop(true);
      db.close();
      rmSync(dir, { recursive: true });
    },
  };
}
test("bounded search and context expose capture IDs and exact row locators, not fake files", async () => {
  const f = setup();
  try {
    const signal = new AbortController().signal;
    const search = await f.service.search({ query: "water" }, "s", signal);
    expect(search.results[0]).toMatchObject({
      document_id,
      capture_originals: [mapping],
    });
    const context = await f.service.readDocument({ document_id }, "s", signal);
    expect(context.chunks[0]).toMatchObject({
      document_id,
      capture_originals: [mapping],
    });
    expect(f.service.stats().admitted).toBe(2);
    expect(JSON.stringify(search)).not.toContain("download_url");
  } finally {
    f.close();
  }
});

test("offline mapping import never creates a missing target", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capture-import-missing-"));
  const catalog = join(dir, "missing.sqlite");
  const input = join(dir, "mapping.jsonl");
  try {
    writeFileSync(
      input,
      JSON.stringify({ derived_document_id: document_id, ...mapping }) + "\n",
    );
    expect(existsSync(catalog)).toBe(false);
    await expect(
      importCaptureProjections(
        config(originalEnv(catalog)).originals!,
        "public",
        input,
      ),
    ).rejects.toThrow();
    expect(existsSync(catalog)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("offline import rejects schema v999 even with empty input and preserves mappings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capture-import-schema-"));
  const catalog = join(dir, "catalog.sqlite");
  const input = join(dir, "mapping.jsonl");
  fixtureCatalog(catalog);
  const options = config(originalEnv(catalog)).originals!;
  const db = new Database(catalog);
  try {
    writeFileSync(
      input,
      JSON.stringify({ derived_document_id: document_id, ...mapping }) + "\n",
    );
    await importCaptureProjections(options, "public", input);
    db.exec("PRAGMA user_version=999");
    const before = db.query("SELECT * FROM capture_projections").all();
    writeFileSync(input, "");
    await expect(
      importCaptureProjections(options, "public", input),
    ).rejects.toThrow();
    expect(db.query("SELECT * FROM capture_projections").all()).toEqual(before);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

for (const [name, sql] of [
  ["WAL journal", "PRAGMA journal_mode=WAL"],
  ["extra originals column", "ALTER TABLE originals ADD COLUMN extra TEXT"],
  [
    "extra generated originals column",
    "ALTER TABLE originals ADD COLUMN extra TEXT GENERATED ALWAYS AS (sha256) VIRTUAL",
  ],
  [
    "extra generated membership column",
    "ALTER TABLE corpus_originals ADD COLUMN extra TEXT GENERATED ALWAYS AS (corpus) VIRTUAL",
  ],
  [
    "originals view",
    "ALTER TABLE originals RENAME TO saved_originals; CREATE VIEW originals AS SELECT * FROM saved_originals",
  ],
  ["missing originals table", "DROP TABLE originals"],
  [
    "reordered membership columns",
    `
    DROP TABLE corpus_originals;
    CREATE TABLE corpus_originals (sha256 TEXT NOT NULL REFERENCES originals(sha256), corpus TEXT NOT NULL, PRIMARY KEY(corpus,sha256));`,
  ],
  [
    "wrong membership primary key",
    `
    DROP TABLE corpus_originals;
    CREATE TABLE corpus_originals (corpus TEXT NOT NULL, sha256 TEXT NOT NULL REFERENCES originals(sha256), PRIMARY KEY(sha256,corpus));`,
  ],
  [
    "missing membership foreign key",
    `
    DROP TABLE corpus_originals;
    CREATE TABLE corpus_originals (corpus TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(corpus,sha256));`,
  ],
  [
    "reordered projection columns",
    `
    ALTER TABLE capture_projections RENAME TO saved;
    ${captureProjectionDDL.replace("corpus TEXT NOT NULL, derived_document_id TEXT NOT NULL", "derived_document_id TEXT NOT NULL, corpus TEXT NOT NULL")};
    INSERT INTO capture_projections (corpus,derived_document_id,source_key,original_document_id,source_row_id,asset,snapshot)
      SELECT corpus,derived_document_id,source_key,original_document_id,source_row_id,asset,snapshot FROM saved;
    DROP TABLE saved;`,
  ],
  [
    "extra projection column",
    "ALTER TABLE capture_projections ADD COLUMN extra TEXT",
  ],
  [
    "extra generated projection column",
    "ALTER TABLE capture_projections ADD COLUMN extra TEXT GENERATED ALWAYS AS (corpus) VIRTUAL",
  ],
  [
    "wrong projection primary key",
    `
    ALTER TABLE capture_projections RENAME TO saved;
    ${captureProjectionDDL.replace("PRIMARY KEY(corpus,derived_document_id,source_key)", "PRIMARY KEY(derived_document_id,corpus,source_key)")};
    INSERT INTO capture_projections SELECT * FROM saved;
    DROP TABLE saved;`,
  ],
  [
    "projection view",
    "ALTER TABLE capture_projections RENAME TO saved; CREATE VIEW capture_projections AS SELECT * FROM saved",
  ],
] as const) {
  for (const empty of [false, true]) {
    test(`offline import rejects ${name} with ${empty ? "empty" : "nonempty"} input without mutation`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "capture-import-schema-"));
      const catalog = join(dir, "catalog.sqlite");
      const input = join(dir, "mapping.jsonl");
      fixtureCatalog(catalog);
      const options = config(originalEnv(catalog)).originals!;
      const db = new Database(catalog);
      try {
        const line =
          JSON.stringify({ derived_document_id: document_id, ...mapping }) +
          "\n";
        writeFileSync(input, line);
        await importCaptureProjections(options, "public", input);
        db.exec(sql);
        const before = db.query("SELECT * FROM capture_projections").all();
        const schema = db
          .query("SELECT * FROM sqlite_master ORDER BY name")
          .all();
        writeFileSync(input, empty ? "" : line);
        await expect(
          importCaptureProjections(options, "public", input),
        ).rejects.toThrow();
        expect(db.query("SELECT * FROM capture_projections").all()).toEqual(
          before,
        );
        expect(
          db.query("SELECT * FROM sqlite_master ORDER BY name").all(),
        ).toEqual(schema);
      } finally {
        db.close();
        rmSync(dir, { recursive: true });
      }
    });
  }
}

for (const hasProjectionTable of [false, true]) {
  test(`valid empty import ${hasProjectionTable ? "clears only selected corpus" : "initializes optional projection table"}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "capture-import-empty-"));
    const catalog = join(dir, "catalog.sqlite");
    const input = join(dir, "mapping.jsonl");
    fixtureCatalog(catalog);
    const options = config(originalEnv(catalog)).originals!;
    const db = new Database(catalog);
    try {
      let other: unknown[] = [];
      if (hasProjectionTable) {
        writeFileSync(
          input,
          JSON.stringify({ derived_document_id: document_id, ...mapping }) +
            "\n",
        );
        await importCaptureProjections(options, "public", input);
        db.exec(
          "INSERT INTO capture_projections SELECT 'other',derived_document_id,source_key,original_document_id,source_row_id,asset,snapshot FROM capture_projections",
        );
        other = db
          .query("SELECT * FROM capture_projections WHERE corpus='other'")
          .all();
      }
      const originals = db.query("SELECT * FROM originals").all();
      const membership = db.query("SELECT * FROM corpus_originals").all();
      writeFileSync(input, "");
      expect(await importCaptureProjections(options, "public", input)).toBe(0);
      expect(await importCaptureProjections(options, "public", input)).toBe(0);
      expect(
        db
          .query("SELECT * FROM capture_projections WHERE corpus='public'")
          .all(),
      ).toEqual([]);
      expect(
        db
          .query("SELECT * FROM capture_projections WHERE corpus='other'")
          .all(),
      ).toEqual(other);
      expect(db.query("SELECT * FROM originals").all()).toEqual(originals);
      expect(db.query("SELECT * FROM corpus_originals").all()).toEqual(
        membership,
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true });
    }
  });
}

test("offline import rolls back excess locators without changing prior mappings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capture-import-overflow-"));
  const catalog = join(dir, "catalog.sqlite");
  const input = join(dir, "mapping.jsonl");
  fixtureCatalog(catalog);
  const options = config(originalEnv(catalog)).originals!;
  const db = new Database(catalog);
  try {
    writeFileSync(
      input,
      JSON.stringify({ derived_document_id: document_id, ...mapping }) + "\n",
    );
    await importCaptureProjections(options, "public", input);
    const before = db.query("SELECT * FROM capture_projections").all();
    writeFileSync(
      input,
      Array.from({ length: 5 }, (_, i) => {
        const source_row_id = `row-${i}`;
        return JSON.stringify({
          derived_document_id: document_id,
          ...mapping,
          source_row_id,
          source_key: `socrata:${mapping.asset}:${mapping.snapshot}:${source_row_id}`,
        });
      }).join("\n") + "\n",
    );
    await expect(
      importCaptureProjections(options, "public", input),
    ).rejects.toThrow("too many locators");
    expect(db.query("SELECT * FROM capture_projections").all()).toEqual(before);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test("offline mapping import is idempotent and rolls back invalid mappings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capture-import-"));
  const catalog = join(dir, "catalog.sqlite"),
    input = join(dir, "mapping.jsonl");
  fixtureCatalog(catalog);
  const record = { derived_document_id: document_id, ...mapping };
  const options = config(originalEnv(catalog)).originals!;
  try {
    writeFileSync(input, JSON.stringify(record) + "\n");
    expect(await importCaptureProjections(options, "public", input)).toBe(1);
    expect(await importCaptureProjections(options, "public", input)).toBe(1);
    const cli = Bun.spawnSync(
      [
        "bun",
        join(import.meta.dir, "../scripts/import-capture-projections.ts"),
        "public",
        input,
      ],
      { env: { ...process.env, ...originalEnv(catalog) } },
    );
    expect(cli.exitCode).toBe(0);
    expect(JSON.parse(cli.stdout.toString())).toEqual({
      status: "imported",
      records: 1,
    });
    const db = new Database(catalog);
    const before = db.query("SELECT * FROM capture_projections").all();
    expect(before).toHaveLength(1);
    expect(before[0]).toEqual({ corpus: "public", ...record });
    db.close();
    writeFileSync(
      input,
      JSON.stringify(record) +
        "\n" +
        JSON.stringify({ ...record, source_row_id: "wrong" }) +
        "\n",
    );
    await expect(
      importCaptureProjections(options, "public", input),
    ).rejects.toThrow();
    const check = new Database(catalog);
    expect(check.query("SELECT * FROM capture_projections").all()).toEqual(
      before,
    );
    check.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

for (const [name, sql] of [
  [
    "cross-corpus capture membership",
    "DELETE FROM corpus_originals WHERE corpus='public'",
  ],
  [
    "invalid locator",
    "UPDATE capture_projections SET source_row_id='row-wrong'",
  ],
  [
    "invalid original ID",
    "UPDATE capture_projections SET original_document_id='metadata:' || substr(original_document_id,8)",
  ],
  ["wrong bucket", "UPDATE originals SET bucket='private-other'"],
  [
    "projection view instead of table",
    "DROP TABLE capture_projections; CREATE VIEW capture_projections AS SELECT 1 AS secret",
  ],
  [
    "invalid projection schema",
    "ALTER TABLE capture_projections ADD COLUMN secret TEXT",
  ],
] as const) {
  test(`projection fails closed on ${name}`, async () => {
    const f = setup();
    try {
      f.db.exec(sql);
      await expect(
        f.service.search({ query: "water" }, "s", new AbortController().signal),
      ).rejects.toThrow("original_unavailable");
      expect(f.service.stats().active).toBe(0);
    } finally {
      f.close();
    }
  });
}
test("projection never truncates an excessive locator set", async () => {
  const f = setup();
  try {
    const insert = f.db.query(
      "INSERT INTO capture_projections VALUES (?,?,?,?,?,?,?)",
    );
    for (let i = 0; i < 4; i++) {
      const row = `row-${i}`;
      insert.run(
        "public",
        document_id,
        `socrata:${mapping.asset}:${mapping.snapshot}:${row}`,
        mapping.original_document_id,
        row,
        mapping.asset,
        mapping.snapshot,
      );
    }
    await expect(
      f.service.readDocument(
        { document_id },
        "s",
        new AbortController().signal,
      ),
    ).rejects.toThrow("original_unavailable");
  } finally {
    f.close();
  }
});
test("old catalogs and unmapped/cross-corpus metadata preserve existing output", async () => {
  const f = setup();
  try {
    f.db.exec("UPDATE capture_projections SET corpus='other'");
    const signal = new AbortController().signal;
    expect(
      (await f.service.search({ query: "water" }, "s", signal)).results[0],
    ).not.toHaveProperty("capture_originals");
    f.db.exec("DROP TABLE capture_projections");
    expect(
      (await f.service.readDocument({ document_id }, "s", signal)).chunks[0],
    ).not.toHaveProperty("capture_originals");
  } finally {
    f.close();
  }
});

test("native SDK discovers and traverses metadata row to capture without minting a metadata original", async () => {
  const { Client, StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/client");
  const { createApp } = await import("../src/app");
  const f = setup();
  const app = createApp(
    config({ ...originalEnv(f.path), MANTICORE_URL: f.backendUrl }),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const client = new Client({ name: "capture-fixture", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
    );
    const tools = (await client.listTools()).tools;
    expect(tools).toHaveLength(3);
    for (const [name, args, field] of [
      ["search_documents", { query: "water" }, "results"],
      ["read_document_chunks", { document_id }, "chunks"],
    ] as const) {
      const response = await client.callTool({ name, arguments: args });
      expect(response.isError).not.toBe(true);
      expect(
        (response.structuredContent as any)[field][0].capture_originals,
      ).toEqual([mapping]);
    }
    expect(app.stats()).toMatchObject({
      admitted: 2,
      originals: { admitted: 0 },
    });
    const noOriginal = await client.callTool({
      name: "get_original_document",
      arguments: { document_id },
    });
    expect(noOriginal.isError).toBe(true);
    expect(JSON.stringify(noOriginal)).toContain("no_original");
    const original = await client.callTool({
      name: "get_original_document",
      arguments: {
        document_id: mapping.original_document_id,
        corpus: "public",
      },
    });
    expect(original.isError).not.toBe(true);
    expect((original.structuredContent as any).document_id).toBe(
      mapping.original_document_id,
    );
    expect(app.stats()).toMatchObject({
      admitted: 2,
      originals: { admitted: 2 },
    });
  } finally {
    await client.close();
    await app.close();
    server.stop(true);
    f.close();
  }
});
