import { test, expect } from "bun:test";
import { parseCandidates } from "../src/search";
import { documentInput, projectDocument } from "../src/document";
import { SearchService } from "../src/service";
import { config } from "../src/config";
const document_id = `metadata:${"a".repeat(64)}`;
const hit = {
  _id: "1",
  _score: 10,
  _knn_dist: 0.1,
  _source: {
    document_id,
    title: "Artificial",
    body: "Valid extracted evidence",
    source_url: "https://example.org/citation",
    kind: "agenda",
    meeting_dates: [],
    page: 0,
    chunk_index: 0,
  },
};
const healthy = { took: 1, timed_out: false, hits: { hits: [hit] } };
const q = documentInput.parse({ document_id });
test("search and context fail closed on warnings/partial or malformed envelopes without exposing diagnostics", () => {
  for (const diagnostic of [
    { warning: "private partial member failure" },
    { warning: " " },
    { warning: [] },
    { warning: {} },
    { warning: false },
    { warning: null },
    { warnings: ["private partial member failure"] },
    { warnings: {} },
    { error: false },
    { error: 0 },
    { error: null },
    { error: {} },
    { timed_out: "false" },
    { timed_out: null },
    { took: "1" },
    { took: -1 },
    { partial: true },
  ]) {
    const raw = { ...healthy, ...diagnostic };
    expect(() => parseCandidates(raw, "keyword")).toThrow("upstream_failure");
    expect(() => parseCandidates(raw, "semantic")).toThrow("upstream_failure");
    expect(() => projectDocument(raw, q)).toThrow("upstream_failure");
  }
  for (const raw of [null, [], "private", { ...healthy, hits: [] }]) {
    expect(() => parseCandidates(raw, "keyword")).toThrow("upstream_failure");
    expect(() => projectDocument(raw, q)).toThrow("upstream_failure");
  }
  expect(
    parseCandidates(
      { ...healthy, warning: "", warnings: [], error: "" },
      "keyword",
    ).candidates,
  ).toHaveLength(1);
  expect(
    projectDocument({ ...healthy, warning: "", warnings: [], error: "" }, q)
      .chunks,
  ).toHaveLength(1);
});
for (const diagnostic of [
  { warning: "private partial member failure" },
  {
    warning: {
      reason: "table private_fixture: query time exceeded max_query_time",
    },
  },
  { warnings: ["private partial member failure"] },
  { timed_out: "false" },
])
  test.each([1, 2])(
    "rejected HTTP200 envelope in hybrid leg %i spends2, releases slot and stops further requests",
    async (failedLeg) => {
      let calls = 0;
      const upstream = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          calls++;
          return Response.json(
            calls === failedLeg ? { ...healthy, ...diagnostic } : healthy,
          );
        },
      });
      const service = new SearchService(
        config({
          MCP_PUBLIC_ALIASES: "public=atx_documents",
          MANTICORE_URL: upstream.url.origin,
          MCP_STARTUP_HOLD_MS: "0",
          MCP_TEST_ALLOW_SHORT_HOLD: "1",
          MCP_GLOBAL_RATE_LIMIT: "2",
        }),
      );
      try {
        let failure: unknown;
        try {
          await service.search(
            { query: "water", mode: "hybrid" },
            "a",
            new AbortController().signal,
          );
        } catch (error) {
          failure = error;
        }
        expect(failure).toMatchObject({
          code: "upstream_failure",
          message: "upstream_failure",
        });
        expect(String(failure)).not.toContain("private");
        expect(calls).toBe(failedLeg);
        expect(service.stats()).toMatchObject({
          admitted: 2,
          active: 0,
          upstreamFailures: 1,
        });
        await expect(
          service.search(
            { query: "water" },
            "fresh",
            new AbortController().signal,
          ),
        ).rejects.toThrow("global_rate");
        expect(calls).toBe(failedLeg);
      } finally {
        service.close();
        upstream.stop(true);
      }
    },
  );
test.each([
  "private incomplete chunks",
  { reason: "table private_fixture: query time exceeded max_query_time" },
])(
  "HTTP200 context warning cannot masquerade as complete text/sentinel evidence",
  async (warning) => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({
          ...healthy,
          hits: {
            hits: [
              hit,
              { ...hit, _id: "2", _source: { ...hit._source, chunk_index: 2 } },
            ],
          },
          warning,
        }),
    });
    const service = new SearchService(
      config({
        MCP_PUBLIC_ALIASES: "public=atx_documents",
        MANTICORE_URL: upstream.url.origin,
        MCP_STARTUP_HOLD_MS: "0",
        MCP_TEST_ALLOW_SHORT_HOLD: "1",
      }),
    );
    try {
      await expect(
        service.readDocument(
          { document_id, limit: 1 },
          "a",
          new AbortController().signal,
        ),
      ).rejects.toThrow("upstream_failure");
      expect(service.stats()).toMatchObject({ admitted: 1, active: 0 });
    } finally {
      service.close();
      upstream.stop(true);
    }
  },
);
