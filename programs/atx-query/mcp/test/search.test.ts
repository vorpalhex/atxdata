import { test, expect } from "bun:test";
import {
  inputSchema,
  buildQuery,
  parseCandidates,
  projectSearch,
  boundedJson,
} from "../src/search";
const aliases = { council: "atx_documents" };
test("Manticore 64-bit chunk IDs survive JSON parsing exactly; oversized upstream is stopped", async () => {
  const parsed = await boundedJson(new Response('{"_id":1152921504606846975}'));
  expect(parsed).toEqual({ _id: "1152921504606846975" });
  await expect(boundedJson(new Response("x".repeat(100)), 50)).rejects.toThrow(
    "upstream_size",
  );
});
test("structured literal keyword and native text KNN use only configured identifiers and MVA dates", () => {
  const q = inputSchema.parse({
    query: '"cats" | @title -dogs; DROP TABLE x',
    mode: "keyword",
    corpus: "council",
    kind: "agenda",
    date_from: "2025-01-01",
    date_to: "2025-02-01",
  });
  const b = buildQuery(q, aliases, ["agenda"]);
  expect(b.table).toBe("atx_documents");
  expect(JSON.stringify(b)).not.toContain("query_string");
  expect(JSON.stringify(b)).toContain("meeting_dates");
  expect(JSON.stringify(b)).toContain("20250101");
  const k = buildQuery({ ...q, mode: "semantic" }, aliases, ["agenda"]);
  expect(k.knn).toEqual({ field: "embedding", query: q.query, k: 100 });
  expect(() =>
    buildQuery({ ...q, corpus: "private" }, aliases, ["agenda"]),
  ).toThrow("invalid_input");
  expect(() => buildQuery({ ...q, kind: "*" }, aliases, ["agenda"])).toThrow(
    "invalid_input",
  );
  expect(() => inputSchema.parse({ query: "x", sql: "DELETE" })).toThrow();
  expect(() => inputSchema.parse({ query: "x", limit: 26 })).toThrow();
  expect(() =>
    inputSchema.parse({ query: "x", date_from: "2025-02-30" }),
  ).toThrow();
});
test("projection bounds snippets and strips internal fields; semantic distance is explicit", () => {
  const raw = {
    hits: {
      hits: [
        {
          _id: "123",
          _score: 99,
          _knn_dist: 0.1,
          _source: {
            document_id: "doc",
            title: "A",
            body: "a".repeat(3000),
            // Non-resolving fixture: never read from the filesystem.
            source_url: "file:///FIXTURE/document.pdf",
            kind: "agenda",
            meeting_dates: [20250101],
            page: 2,
            chunk_index: 0,
            provenance: { path: "/private" },
            embedding: [1],
            distance: 0.1,
          },
        },
      ],
    },
  };
  const r = projectSearch(
    [parseCandidates(raw, "semantic")],
    inputSchema.parse({ query: "artificial", mode: "semantic" }),
    false,
  );
  expect(r.results[0]!.snippet.length).toBe(1200);
  expect(r.results[0]!.source_url).toBeNull();
  expect(JSON.stringify(r)).not.toContain("private");
  expect(r.score_kind).toBe("cosine_distance");
  expect(r.results[0]!.score).toBe(0.1);
  expect(() =>
    parseCandidates({ error: "/private secret" }, "keyword"),
  ).toThrow("upstream_failure");
});
