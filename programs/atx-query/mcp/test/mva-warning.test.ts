import { test, expect } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { SearchService } from "../src/service";
import {
  buildQuery,
  inputSchema,
  parseCandidates,
  projectSearch,
} from "../src/search";
import { documentInput, projectDocument } from "../src/document";
test.each([
  { label: "dated proposal", count: 3 },
  { label: "dated authorization", count: 3 },
  { label: "out-of-coverage lookup", count: 0 },
  { label: "dated presentation", count: 7 },
])(
  "artificial regression analogue: $label keeps valid hit count with recognized advisory",
  async ({ label, count }) => {
    // Shape analogues of the parent's four pinned reproductions, not corpus data
    // or a substitute for replaying the actual frozen acceptance requests.
    const hits = Array.from({ length: count }, (_, i) => ({
      ...hit,
      _id: String(i + 1),
      _source: {
        ...hit._source,
        document_id: `metadata:${i.toString(16).padStart(64, "0")}`,
        body: `Artificial ${label} ${i}`,
      },
    }));
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json(response(hits)),
    });
    const service = new SearchService(options(upstream.url.origin));
    try {
      const result = await service.search(
        {
          query: `artificial ${label}`,
          date_from: "2025-01-01",
          date_to: "2025-01-20",
        },
        "a",
        new AbortController().signal,
      );
      expect(result.results).toHaveLength(count);
      expect(result.mva_filter_warning).toBe(true);
      expect(service.stats()).toMatchObject({ admitted: 1, active: 0 });
    } finally {
      service.close();
      upstream.stop(true);
    }
  },
);
test("capability recognition still rejects partial diagnostics at a full candidate cap", () => {
  const q = inputSchema.parse({ query: "artificial", date_from: "2025-01-01" });
  const body = buildQuery(q, { public: "atx_documents" }, []);
  const hits = Array.from({ length: 100 }, (_, i) => ({
    ...hit,
    _id: String(i + 1),
  }));
  const raw = response(hits);
  expect(
    projectSearch([parseCandidates(raw, "keyword", body)], q, false),
  ).toMatchObject({ candidate_limit_reached: true, mva_filter_warning: true });
  expect(() =>
    parseCandidates(
      { ...raw, warnings: ["partial member failure"] },
      "keyword",
      body,
    ),
  ).toThrow("upstream_failure");
  for (const name of ["a", "a".repeat(64)]) {
    expect(
      parseCandidates(
        response([hit], {
          reason: reason.replace("artificial_member_01", name),
        }),
        "keyword",
        body,
      ).mva_filter_warning,
    ).toBe(true);
  }
});
const reason =
  "table artificial_member_01: use an explicit ANY()/ALL() around a filter on MVA column";
const hit = {
  _id: "18446744073709551615",
  _score: 9,
  _knn_dist: 0.1,
  _source: {
    document_id: `metadata:${"a".repeat(64)}`,
    title: "Artificial MVA fixture",
    body: "Existing extracted evidence",
    source_url: "https://example.org/citation",
    kind: "agenda",
    meeting_dates: [20250101, 20250120],
    page: 0,
    chunk_index: 0,
  },
};
const response = (hits = [hit], warning: unknown = { reason }) => ({
  took: 1,
  timed_out: false,
  hits: { hits },
  warning,
});
const options = (url: string) =>
  config({
    MCP_PUBLIC_ALIASES: "public=atx_documents",
    MANTICORE_URL: url,
    MCP_STARTUP_HOLD_MS: "0",
    MCP_TEST_ALLOW_SHORT_HOLD: "1",
  });
test.each(["keyword", "semantic"] as const)(
  "%s recognizes only exact scoped advisory with valid hits or honest empty results",
  (mode) => {
    const q = inputSchema.parse({
      query: "artificial water",
      mode,
      date_from: "2025-01-01",
      date_to: "2025-01-20",
    });
    const body = buildQuery(q, { public: "atx_documents" }, []);
    for (const hits of [[hit], []]) {
      const leg = parseCandidates(response(hits), mode, body);
      expect(leg.mva_filter_warning).toBe(true);
      expect(leg.candidates).toHaveLength(hits.length);
      const projected = projectSearch([leg], q, false);
      expect(projected.mva_filter_warning).toBe(true);
      expect(projected.results).toHaveLength(hits.length);
      expect(projected.warnings.join(" ")).toContain("MVA");
      expect(JSON.stringify(projected)).not.toContain("artificial_member_01");
      expect(JSON.stringify(projected)).not.toContain(reason);
    }
    const clean = parseCandidates(
      { took: 1, timed_out: false, hits: { hits: [hit] } },
      mode,
      body,
    );
    expect(clean.mva_filter_warning).toBe(false);
    expect(projectSearch([clean], q, false).mva_filter_warning).toBe(false);
  },
);
test("advisory requires an actual meeting-date range, never context or unrelated filters", () => {
  for (const extra of [{}, { kind: "agenda" }]) {
    const q = inputSchema.parse({ query: "artificial", ...extra });
    const body = buildQuery(q, { public: "atx_documents" }, ["agenda"]);
    expect(() => parseCandidates(response(), "keyword", body)).toThrow(
      "upstream_failure",
    );
  }
  expect(() => parseCandidates(response(), "keyword")).toThrow(
    "upstream_failure",
  );
  expect(() =>
    projectDocument(
      response(),
      documentInput.parse({ document_id: hit._source.document_id }),
    ),
  ).toThrow("upstream_failure");
  for (const extra of [
    { date_from: "2025-01-01" },
    { date_to: "2025-01-20" },
  ]) {
    const q = inputSchema.parse({ query: "artificial", ...extra });
    expect(
      parseCandidates(
        response(),
        "keyword",
        buildQuery(q, { public: "atx_documents" }, []),
      ).mva_filter_warning,
    ).toBe(true);
  }
});
test("exact advisory never masks partial/unknown/malformed/combined warnings or errors/timeouts", () => {
  const body = buildQuery(
    inputSchema.parse({ query: "artificial", date_from: "2025-01-01" }),
    { public: "atx_documents" },
    [],
  );
  const invalidWarnings: unknown[] = [
    reason,
    { reason, extra: "partial" },
    { reason: reason + "; query time exceeded max_query_time" },
    { reason: reason + "\n" },
    { reason: "partial failure; " + reason },
    { reason: reason.replace("artificial_member_01", "unsafe-name") },
    { reason: reason.replace("artificial_member_01", "a".repeat(65)) },
    { reason: reason.replace("artificial_member_01", "9unsafe") },
    { reason: reason.replace("column", "columns") },
    { reason: [] },
    [{ reason }],
    {
      reason: "table artificial_member_01: query time exceeded max_query_time",
    },
  ];
  for (const warning of invalidWarnings)
    expect(() =>
      parseCandidates(response([hit], warning), "keyword", body),
    ).toThrow("upstream_failure");
  for (const extra of [
    { error: "partial failure" },
    { timed_out: true },
    { warnings: [reason] },
    { partial: true },
  ])
    expect(() =>
      parseCandidates({ ...response(), ...extra }, "keyword", body),
    ).toThrow("upstream_failure");
});
for (const warningLeg of [1, 2, "both"])
  test(
    "hybrid carries recognized advisory from leg " +
      warningLeg +
      " without cost/slot changes",
    async () => {
      let calls = 0;
      const upstream = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(r) {
          const body = await r.json();
          calls++;
          expect(body.query.bool.must).toContainEqual({
            range: { meeting_dates: { gte: 20250101 } },
          });
          return Response.json(
            warningLeg === "both" || calls === warningLeg
              ? response()
              : { hits: { hits: [hit] } },
          );
        },
      });
      const service = new SearchService({
        ...options(upstream.url.origin),
        globalLimit: 2,
      });
      try {
        const result = await service.search(
          {
            query: "artificial water",
            mode: "hybrid",
            date_from: "2025-01-01",
          },
          "a",
          new AbortController().signal,
        );
        expect(result.mva_filter_warning).toBe(true);
        expect(result.results[0]!.chunk_id).toBe(hit._id);
        expect(result.warnings).toHaveLength(4);
        expect(JSON.stringify(result)).not.toContain("artificial_member_01");
        expect(calls).toBe(2);
        expect(service.stats()).toMatchObject({
          admitted: 2,
          active: 0,
          upstreamFailures: 0,
        });
        await expect(
          service.search(
            { query: "artificial" },
            "fresh",
            new AbortController().signal,
          ),
        ).rejects.toThrow("global_rate");
      } finally {
        service.close();
        upstream.stop(true);
      }
    },
  );
for (const failedLeg of [1, 2])
  test(
    "combined advisory/partial warning in leg " +
      failedLeg +
      " fails without refund or second leg after first failure",
    async () => {
      let calls = 0;
      const upstream = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          calls++;
          return Response.json(
            calls === failedLeg
              ? response([hit], { reason: reason + "; partial member failure" })
              : response(),
          );
        },
      });
      const service = new SearchService(options(upstream.url.origin));
      try {
        await expect(
          service.search(
            { query: "artificial", mode: "hybrid", date_from: "2025-01-01" },
            "a",
            new AbortController().signal,
          ),
        ).rejects.toThrow("upstream_failure");
        expect(calls).toBe(failedLeg);
        expect(service.stats()).toMatchObject({ admitted: 2, active: 0 });
      } finally {
        service.close();
        upstream.stop(true);
      }
    },
  );
test("native RPC returns sanitized advisory for dated searches, but unscoped/context/partial cases stay errors", async () => {
  const requests: any[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      const body = await r.json();
      requests.push(body);
      const partial = JSON.stringify(body).includes("partialfixture");
      return Response.json(
        partial
          ? response([hit], { reason: reason + "; partial failure" })
          : response(),
      );
    },
  });
  const app = createApp(options(upstream.url.origin));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const client = new Client({ name: "artificial-mva-fixture", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
    );
    for (const mode of ["keyword", "semantic", "hybrid"]) {
      const result = await client.callTool({
        name: "search_documents",
        arguments: { query: "artificial water", mode, date_from: "2025-01-01" },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        mva_filter_warning: true,
        results: [{ document_id: hit._source.document_id }],
      });
      expect(JSON.stringify(result)).not.toContain("artificial_member_01");
    }
    for (const tool of [
      { name: "search_documents", arguments: { query: "artificial water" } },
      {
        name: "read_document_chunks",
        arguments: { document_id: hit._source.document_id },
      },
      {
        name: "search_documents",
        arguments: {
          query: "partialfixture",
          mode: "hybrid",
          date_from: "2025-01-01",
        },
      },
    ]) {
      const result = await client.callTool(tool);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("upstream_failure");
      expect(JSON.stringify(result)).not.toContain("artificial_member_01");
    }
    expect(app.stats()).toMatchObject({ admitted: 8, active: 0 });
    expect(requests).toHaveLength(7);
  } finally {
    await client.close();
    await app.close();
    server.stop(true);
    upstream.stop(true);
  }
});
