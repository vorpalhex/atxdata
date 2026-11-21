import { test, expect } from "bun:test";
import { config } from "../src/config";
import { SearchService } from "../src/service";
import { inputSchema, parseCandidates, projectSearch } from "../src/search";
import { buildSearchPlan } from "../src/search-plan";
import { pageCandidates } from "../src/ranking";
const options = (url: string) =>
  config({
    MCP_PUBLIC_ALIASES: "public=atx_documents",
    MANTICORE_URL: url,
    MCP_STARTUP_HOLD_MS: "0",
    MCP_TEST_ALLOW_SHORT_HOLD: "1",
    MCP_TIMEOUT_MS: "1000",
  });
const schema = {
  title: "text",
  body: "text",
  document_id: "string",
  source_url: "string",
  kind: "string",
  meeting_dates: "mva",
  page: "uint",
  chunk_index: "uint",
  embedding: "float_vector",
};
const artificialHit = (i = 0) => ({
  _id: String(i + 1),
  _score: i + 1,
  _source: {
    document_id: `sha256:${i.toString(16).padStart(64, "0")}`,
    title: "Artificial",
    body: "Artificial extracted text",
    source_url: "https://example.org/citation",
    kind: "agenda",
    meeting_dates: [20250101],
    page: 1,
    chunk_index: 0,
  },
});
test.each(["keyword", "semantic"] as const)(
  "%s never reports an empty hybrid lexical leg",
  async (mode) => {
    const q = inputSchema.parse({ query: "who is it", mode });
    expect(
      buildSearchPlan(q, { public: "atx_documents" }, []).lexical_terms_empty,
    ).toBe(false);
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ hits: { hits: [] } }),
    });
    const service = new SearchService(options(upstream.url.origin));
    try {
      expect(
        (await service.search(q, "a", new AbortController().signal))
          .lexical_terms_empty,
      ).toBe(false);
    } finally {
      service.close();
      upstream.stop(true);
    }
  },
);
test.each(["keyword", "semantic", "hybrid"] as const)(
  "%s plans bound every backend leg to one embedding thread",
  (mode) => {
    const plan = buildSearchPlan(
      inputSchema.parse({ query: "artificial water", mode }),
      { public: "atx_documents" },
      [],
    );
    for (const leg of plan.legs) {
      expect(leg.body).not.toBeNull();
      expect(leg.body!.options.embeddings_threads).toBe(1);
    }
  },
);
test("citation projection accepts exactly2048 URL units and nulls2049 without fetching", () => {
  const prefix = "https://example.org/";
  const url = prefix + "a".repeat(2048 - prefix.length);
  expect(url.length).toBe(2048);
  const q = inputSchema.parse({ query: "artificial" });
  for (const [raw, expected] of [
    [url, url],
    [url + "a", null],
  ] as const) {
    const h = artificialHit();
    h._source.source_url = raw;
    const result = projectSearch(
      [parseCandidates({ hits: { hits: [h] } }, "keyword")],
      q,
      false,
    );
    expect(result.results[0]!.source_url).toBe(expected);
  }
});
test("offset1 is explicitly invalid for a valid singleton bounded candidate pool", () => {
  const hits = parseCandidates(
    { hits: { hits: [artificialHit()] } },
    "keyword",
  ).candidates;
  expect(pageCandidates(hits, 0, 1, 100).results).toHaveLength(1);
  expect(() => pageCandidates(hits, 1, 1, 100)).toThrow("invalid_offset");
});
test("service latency records elapsed time from a nonzero start, not absolute clock sums", async () => {
  let now = 1000;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      now += 250;
      return Response.json({ hits: { hits: [] } });
    },
  });
  const service = new SearchService(options(upstream.url.origin), () => now);
  try {
    await service.search(
      { query: "artificial" },
      "a",
      new AbortController().signal,
    );
    expect(service.stats().latencyMs).toBe(250);
    now = 2000;
    await service.search(
      { query: "artificial" },
      "a",
      new AbortController().signal,
    );
    expect(service.stats().latencyMs).toBe(500);
    expect(service.stats()).toMatchObject({ completed: 2, active: 0 });
  } finally {
    service.close();
    upstream.stop(true);
  }
});
test("readiness refreshes at exactly5000ms, fails closed on real backend errors and close overrides cached true", async () => {
  let now = 1000,
    calls = 0,
    healthy = true;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(new URL(request.url).pathname).toBe("/sql");
      expect(await request.text()).toBe("DESCRIBE atx_documents");
      calls++;
      return healthy
        ? Response.json([
            {
              data: Object.entries(schema).map(([Field, Type]) => ({
                Field,
                Type,
              })),
            },
          ])
        : new Response("Artificial unavailable backend", { status: 500 });
    },
  });
  const service = new SearchService(options(upstream.url.origin), () => now);
  try {
    expect(await service.ready()).toBe(true);
    expect(calls).toBe(1);
    healthy = false;
    now = 5999;
    expect(await service.ready()).toBe(true);
    expect(calls).toBe(1);
    now = 6000;
    expect(await service.ready()).toBe(false);
    expect(calls).toBe(2);
    healthy = true;
    now = 10999;
    expect(await service.ready()).toBe(false);
    expect(calls).toBe(2);
    now = 11000;
    expect(await service.ready()).toBe(true);
    expect(calls).toBe(3);
    service.close();
    expect(await service.ready()).toBe(false);
    expect(calls).toBe(3);
  } finally {
    service.close();
    upstream.stop(true);
  }
});
test("public search accepts exactly128KiB projected UTF8 and rejects one additional byte", async () => {
  const prefix = "https://example.org/";
  const hits = Array.from({ length: 25 }, (_, i) => ({
    ...artificialHit(i),
    _source: {
      ...artificialHit(i)._source,
      title: "é".repeat(512),
      body: "a".repeat(1200),
      source_url: prefix + "a".repeat(2048 - prefix.length),
    },
  }));
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ hits: { hits } }),
  });
  const service = new SearchService(options(upstream.url.origin));
  const call = () =>
    service.search(
      { query: "artificial", grouping: "chunk", limit: 25 },
      "a",
      new AbortController().signal,
    );
  try {
    // Size using a successful real public-service result, not private execute
    // access or a forged projected object. Every source field remains bounded.
    const baseline = await call();
    let remaining = 131072 - Buffer.byteLength(JSON.stringify(baseline));
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThan(25 * 1200);
    for (const hit of hits) {
      const extra = Math.min(remaining, 1200);
      // é adds exactly one UTF8 byte over a while retaining1200 UTF16 units.
      hit._source.body = "é".repeat(extra) + "a".repeat(1200 - extra);
      remaining -= extra;
    }
    expect(remaining).toBe(0);
    const exact = await call();
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(131072);
    expect(exact.results).toHaveLength(25);
    const room = hits.find((hit) => hit._source.body.includes("a"));
    expect(room).toBeDefined();
    const before = Buffer.byteLength(room!._source.body);
    room!._source.body = room!._source.body.replace("a", "é");
    expect(Buffer.byteLength(room!._source.body)).toBe(before + 1);
    const over = projectSearch(
      [parseCandidates({ hits: { hits } }, "keyword")],
      inputSchema.parse({ query: "artificial", grouping: "chunk", limit: 25 }),
      false,
    );
    expect(Buffer.byteLength(JSON.stringify(over))).toBe(131073);
    await expect(call()).rejects.toThrow("output_size");
    expect(service.stats()).toMatchObject({ admitted: 3, active: 0 });
  } finally {
    service.close();
    upstream.stop(true);
  }
});
