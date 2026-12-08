import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { mediaTypes } from "../src/original";

import { fixtureCatalog, originalEnv, sha } from "./original-fixture";

test("native SDK advertises optional original tool, returns pinned metadata link, and charges separate budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "original-native-"));
  const path = join(dir, "catalog.sqlite");
  fixtureCatalog(path);
  const app = createApp(config(originalEnv(path)));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const client = new Client({ name: "original-fixture", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
    );
    const tools = (await client.listTools()).tools;
    const tool = tools.find((t) => t.name === "get_original_document");
    expect(tool).toBeDefined();
    expect(tool!.inputSchema.additionalProperties).toBe(false);
    const response = await client.callTool({
      name: "get_original_document",
      arguments: { document_id: `sha256:${sha}` },
    });
    expect(response.isError).not.toBe(true);
    const result = response.structuredContent as any;
    expect(result.sha256).toBe(sha);
    expect(result.byte_length).toBe(123);
    const url = new URL(result.download_url);
    expect(url.searchParams.get("versionId")).toBe("fixture-version");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("response-content-disposition")).toBe(
      'attachment; filename="test.pdf"',
    );
    expect(url.searchParams.get("response-content-type")).toBe(
      "application/pdf",
    );
    expect(url.searchParams.has("response-content-encoding")).toBe(false);
    expect(url.pathname).toBe(`/fixture-bucket/originals/sha256/aa/${sha}`);
    expect(Object.keys(result).sort()).toEqual(
      [
        "document_id",
        "sha256",
        "byte_length",
        "media_type",
        "filename",
        "download_url",
        "expires_at",
      ].sort(),
    );
    expect(app.stats().admitted).toBe(0);
    expect(app.stats()).toMatchObject({
      originals: { admitted: 1, rejected: {}, active: 0, sessions: 1 },
    });
    for (const [input, code] of [
      [{ document_id: `sha256:${sha}`, corpus: "other" }, "original_not_found"],
      [{ document_id: `sha256:${sha}` }, "session_rate"],
    ] as const) {
      const error = await client.callTool({
        name: "get_original_document",
        arguments: input,
      });
      expect(error.isError).toBe(true);
      expect(JSON.stringify(error)).toContain(code);
      expect(JSON.stringify(error)).not.toContain("fixture-read-only-secret");
    }
    expect(app.stats()).toMatchObject({
      originals: {
        admitted: 2,
        rejected: { session_rate: 1 },
        active: 0,
        sessions: 1,
      },
    });
    const aggregates = JSON.stringify(app.stats());
    for (const privateValue of [
      sha,
      path,
      "fixture-read-only-secret",
      "fixture-read-only-id",
      "fixture-version",
      "download_url",
    ])
      expect(aggregates).not.toContain(privateValue);
  } finally {
    await client.close();
    await app.close();
    server.stop(true);
    rmSync(dir, { recursive: true });
  }
});

test("Python standard-library publisher schema is readable by Bun without a mirrored schema fixture", async () => {
  const dir = mkdtempSync(join(tmpdir(), "original-crosslang-"));
  const path = join(dir, "catalog.sqlite");
  const python = Bun.spawnSync(
    [
      "python3",
      "-c",
      `from pathlib import Path
from types import SimpleNamespace
from atx_query.original_catalog import catalog, record_verified
from atx_query.original_manifest import MEDIA_TYPES
print(__import__('json').dumps(sorted(MEDIA_TYPES)))
with catalog(Path(__import__('sys').argv[1])) as conn:
 record_verified(conn, SimpleNamespace(corpus='public',sha256='${sha}',key='originals/sha256/aa/${sha}',media_type='application/octet-stream',filename='python.bin'), 'fixture-bucket', 'python-verified-version', 987)
`,
      path,
    ],
    { env: { ...process.env, PYTHONPATH: join(import.meta.dir, "../../src") } },
  );
  expect(python.exitCode).toBe(0);
  expect(JSON.parse(python.stdout.toString())).toEqual([...mediaTypes].sort());
  const { OriginalService } = await import("../src/original-service");
  const service = new OriginalService(config(originalEnv(path)));
  try {
    const row = await service.issue(
      { document_id: `sha256:${sha}` },
      "crosslang",
      new AbortController().signal,
    );
    expect(row.byte_length).toBe(987);
    expect(row.filename).toBe("python.bin");
    expect(new URL(row.download_url).searchParams.get("versionId")).toBe(
      "python-verified-version",
    );
  } finally {
    service.close();
    rmSync(dir, { recursive: true });
  }
});

test("disabled originals adds no internal aggregate fields", async () => {
  const app = createApp(config({ MCP_PUBLIC_ALIASES: "public=documents" }));
  try {
    expect(Object.hasOwn(app.stats(), "originals")).toBe(false);
  } finally {
    await app.close();
  }
});
