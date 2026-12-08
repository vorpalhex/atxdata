import { test, expect } from "bun:test";
import { SearchService } from "../src/service";
import { config } from "../src/config";
const document_id = `sha256:${"a".repeat(64)}`;
const args = { document_id };
const options = (url: string, extra: Record<string, string> = {}) =>
  config({
    MCP_PUBLIC_ALIASES: "public=atx_documents",
    MANTICORE_URL: url,
    MCP_STARTUP_HOLD_MS: "0",
    MCP_TEST_ALLOW_SHORT_HOLD: "1",
    ...extra,
  });
test("context service enforces upstream/output byte limits and exact numeric uint64 IDs", async () => {
  let body = "";
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(body),
  });
  const service = new SearchService(options(upstream.url.origin));
  const call = () =>
    service.readDocument(args, "a", new AbortController().signal);
  const source = {
    document_id,
    title: "Artificial",
    source_url: "https://example.org",
    page: 1,
    chunk_index: 0,
    kind: "backup",
    meeting_dates: [],
    body: "text",
  };
  try {
    body = JSON.stringify({
      hits: { hits: [{ _id: "ID", _source: source }] },
    }).replace('"ID"', "18446744073709551615");
    expect((await call()).chunks[0]!.chunk_id).toBe("18446744073709551615");
    body = " ".repeat(262145);
    await expect(call()).rejects.toThrow("upstream_size");
    body = JSON.stringify({
      hits: {
        hits: Array.from({ length: 10 }, (_, i) => ({
          _id: String(i),
          _source: { ...source, chunk_index: i, body: "\u0001".repeat(8192) },
        })),
      },
    });
    // Valid JSON bodies over the upstream bound are rejected before projection.
    await expect(
      service.readDocument(
        { ...args, limit: 10 },
        "a",
        new AbortController().signal,
      ),
    ).rejects.toThrow("upstream_size");
    body = JSON.stringify({
      hits: {
        hits: Array.from({ length: 10 }, (_, i) => ({
          _id: String(i),
          _source: { ...source, chunk_index: i, body: "漢".repeat(5000) },
        })),
      },
    });
    await expect(
      service.readDocument(
        { ...args, limit: 10 },
        "a",
        new AbortController().signal,
      ),
    ).rejects.toThrow("output_size");
    expect(service.stats().active).toBe(0);
    expect(service.stats().admitted).toBe(4);
  } finally {
    service.close();
    upstream.stop(true);
  }
});
test("context uses same backend slot; validates before admission, holds startup and cancels on shutdown", async () => {
  let started!: () => void;
  const began = new Promise<void>((r) => (started = r));
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      started();
      await Bun.sleep(150);
      return Response.json({ hits: { hits: [] } });
    },
  });
  const service = new SearchService(options(upstream.url.origin));
  try {
    await expect(
      service.readDocument(
        { ...args, path: "/source" },
        "a",
        new AbortController().signal,
      ),
    ).rejects.toThrow("invalid_input");
    const pending = service.readDocument(
      args,
      "a",
      new AbortController().signal,
    );
    await began;
    await expect(
      service.search({ query: "water" }, "b", new AbortController().signal),
    ).rejects.toThrow("busy");
    service.close();
    await expect(pending).rejects.toThrow("cancelled");
    expect(service.stats().active).toBe(0);
    await expect(
      service.readDocument(args, "a", new AbortController().signal),
    ).rejects.toThrow("cancelled");
    expect(service.stats().admitted).toBe(1);
    const held = new SearchService(
      options(upstream.url.origin, { MCP_STARTUP_HOLD_MS: "60000" }),
    );
    try {
      await expect(
        held.readDocument(args, "a", new AbortController().signal),
      ).rejects.toThrow("startup_hold");
    } finally {
      held.close();
    }
  } finally {
    service.close();
    upstream.stop(true);
  }
});
test("context deadline, invalid alias and session budgets use shared lifecycle", async () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      await Bun.sleep(100);
      return Response.json({ hits: { hits: [] } });
    },
  });
  const service = new SearchService(
    options(upstream.url.origin, {
      MCP_TIMEOUT_MS: "10",
      MCP_SESSION_RATE_LIMIT: "1",
    }),
  );
  try {
    await expect(
      service.readDocument(
        { ...args, corpus: "physical_table" },
        "a",
        new AbortController().signal,
      ),
    ).rejects.toThrow("invalid_input");
    await expect(
      service.readDocument(args, "a", new AbortController().signal),
    ).rejects.toThrow("upstream_timeout");
    await expect(
      service.search({ query: "water" }, "a", new AbortController().signal),
    ).rejects.toThrow("session_rate");
    expect(service.stats().admitted).toBe(1);
    expect(service.stats().active).toBe(0);
  } finally {
    service.close();
    upstream.stop(true);
  }
});
