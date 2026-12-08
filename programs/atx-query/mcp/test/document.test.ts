import { test, expect } from "bun:test";
import {
  documentInput,
  buildDocumentQuery,
  projectDocument,
} from "../src/document";
import { SearchService } from "../src/service";
import { config } from "../src/config";
const document_id = `metadata:${"a".repeat(64)}`;
const args = documentInput.parse({ document_id });

test("context text boundary, original pages, safe citation URL and maximum keyset", () => {
  const original = `sha256:${"b".repeat(64)}`;
  const q = documentInput.parse({
    document_id: original,
    start_chunk: 4294967295,
    limit: 10,
    corpus: "public",
  });
  const h = hit(4294967295, "z".repeat(8192));
  const raw = {
    hits: {
      hits: [
        {
          ...h,
          _source: {
            ...h._source,
            document_id: original,
            page: 7,
            source_url: "file:///private/source",
          },
        },
      ],
    },
  };
  const result = projectDocument(raw, q);
  expect(result.chunks[0]!.text_truncated).toBe(false);
  expect(result.chunks[0]!.source_url).toBeNull();
  expect(result.chunks[0]!.page).toBe(7);
  expect(result.next_chunk).toBeNull();
  expect(buildDocumentQuery(q, { public: "atx_documents" }).limit).toBe(11);
  expect(() =>
    projectDocument(
      { hits: { hits: Array.from({ length: 12 }, (_, i) => hit(i)) } },
      args,
    ),
  ).toThrow("upstream_failure");
  expect(() =>
    projectDocument(
      { hits: { hits: [hit(0), hit(1), hit(2)] } },
      { ...args, limit: 1 },
    ),
  ).toThrow("upstream_failure");
  expect(() =>
    projectDocument(
      { hits: { hits: [{ ...hit(0), _id: 18446744073709551615 }] } },
      args,
    ),
  ).toThrow("upstream_failure");
});

const hit = (chunk_index: number, body = "extracted") => ({
  _id: "18446744073709551615",
  _source: {
    document_id,
    chunk_index,
    page: 0,
    title: "Artificial title",
    body,
    source_url: "https://example.org/citation",
    kind: "agenda",
    meeting_dates: [20250101],
    embedding: [1],
    provenance: "private",
  },
});
test("strict context inputs and configured public alias only", () => {
  expect(args).toEqual({ document_id, start_chunk: 0, limit: 5 });
  for (const bad of [
    "sha256:abc",
    `sha256:${"A".repeat(64)}`,
    "/file",
    "https://example.org",
  ])
    expect(documentInput.safeParse({ document_id: bad }).success).toBe(false);
  for (const extra of [
    { start_chunk: -1 },
    { start_chunk: 0.5 },
    { start_chunk: 4294967296 },
    { limit: 11 },
    { limit: 0 },
    { sql: "select" },
    { path: "/x" },
  ])
    expect(documentInput.safeParse({ document_id, ...extra }).success).toBe(
      false,
    );
  expect(() =>
    buildDocumentQuery(
      { ...args, corpus: "atx_documents" },
      { public: "atx_documents" },
    ),
  ).toThrow("invalid_input");
  expect(buildDocumentQuery(args, { public: "atx_documents" })).toEqual({
    table: "atx_documents",
    limit: 6,
    _source: [
      "document_id",
      "title",
      "body",
      "source_url",
      "kind",
      "meeting_dates",
      "page",
      "chunk_index",
    ],
    query: {
      bool: {
        must: [
          { equals: { document_id } },
          { range: { chunk_index: { gte: 0 } } },
        ],
      },
    },
    sort: [{ chunk_index: "asc" }],
    options: { max_query_time: 4000, max_matches: 1000 },
  });
});
test("context projects extracted text, page zero, exact IDs and sentinel continuation without scores", () => {
  const result = projectDocument(
    { hits: { hits: [hit(0, "x".repeat(8193)), hit(2)] } },
    { ...args, limit: 1 },
  );
  expect(result.next_chunk).toBe(2);
  expect(result.chunks[0]).toEqual({
    chunk_id: "18446744073709551615",
    document_id,
    chunk_index: 0,
    page: 0,
    title: "Artificial title",
    text: "x".repeat(8192),
    text_truncated: true,
    source_url: "https://example.org/citation",
    kind: "agenda",
    meeting_dates: [20250101],
  });
  expect(projectDocument({ hits: { hits: [] } }, args)).toEqual({
    chunks: [],
    next_chunk: null,
  });
  expect(
    projectDocument({ hits: { hits: [hit(2)] } }, args).next_chunk,
  ).toBeNull();
});
test("context rejects mismatched documents, unordered/duplicate/out-of-range chunks and upstream errors", () => {
  for (const hits of [
    [hit(2), hit(1)],
    [hit(1), hit(1)],
    [
      {
        ...hit(0),
        _source: { ...hit(0)._source, document_id: `sha256:${"b".repeat(64)}` },
      },
    ],
  ])
    expect(() => projectDocument({ hits: { hits } }, args)).toThrow(
      "upstream_failure",
    );
  expect(() =>
    projectDocument({ hits: { hits: [hit(0)] } }, { ...args, start_chunk: 1 }),
  ).toThrow("upstream_failure");
  expect(() =>
    projectDocument({ timed_out: true, hits: { hits: [] } }, args),
  ).toThrow("upstream_failure");
});
test("context and search share atomic budget, backend slot and cancellation lifecycle", async () => {
  let started!: () => void;
  const began = new Promise<void>((r) => (started = r));
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      started();
      await Bun.sleep(100);
      return Response.json({ hits: { hits: [] } });
    },
  });
  const service = new SearchService(
    config({
      MCP_PUBLIC_ALIASES: "public=atx_documents",
      MANTICORE_URL: upstream.url.origin,
      MCP_STARTUP_HOLD_MS: "0",
      MCP_TEST_ALLOW_SHORT_HOLD: "1",
      MCP_GLOBAL_RATE_LIMIT: "1",
    }),
  );
  const controller = new AbortController();
  try {
    const pending = service.readDocument(args, "a", controller.signal);
    await began;
    await expect(
      service.search({ query: "water" }, "b", controller.signal),
    ).rejects.toThrow("global_rate");
    controller.abort();
    await expect(pending).rejects.toThrow("cancelled");
    expect(service.stats().active).toBe(0);
    expect(service.stats().admitted).toBe(1);
    await expect(
      service.readDocument(args, "fresh", new AbortController().signal),
    ).rejects.toThrow("global_rate");
  } finally {
    service.close();
    upstream.stop(true);
  }
});
