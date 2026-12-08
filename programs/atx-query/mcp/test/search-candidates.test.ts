import { test, expect } from "bun:test";
import { parseCandidates, projectSearch, inputSchema } from "../src/search";
const hit = (id: string, score: number, doc = id, body = id) => ({
  _id: id,
  _score: score,
  _knn_dist: score,
  _source: {
    document_id: doc,
    title: "Artificial",
    body,
    source_url: "https://example.org",
    kind: "agenda",
    meeting_dates: [],
    page: 1,
    chunk_index: 0,
    provenance: "private",
    embedding: [1],
  },
});
test("bounded candidate parser accepts100, sorts native scores and rejects101, duplicate IDs, missing semantic distances", () => {
  const hits = Array.from({ length: 100 }, (_, i) => hit(String(i), i));
  expect(
    parseCandidates({ hits: { hits } }, "keyword").candidates[0]!.chunk_id,
  ).toBe("99");
  expect(
    parseCandidates({ hits: { hits } }, "semantic").candidates[0]!.chunk_id,
  ).toBe("0");
  expect(() =>
    parseCandidates({ hits: { hits: [...hits, hit("101", 101)] } }, "keyword"),
  ).toThrow("upstream_failure");
  expect(() =>
    parseCandidates({ hits: { hits: [hit("1", 1), hit("1", 2)] } }, "keyword"),
  ).toThrow("upstream_failure");
  expect(() =>
    parseCandidates(
      { hits: { hits: [{ ...hit("1", 1), _knn_dist: undefined }] } },
      "semantic",
    ),
  ).toThrow("semantic_unavailable");
});
test("hybrid projection carries honest bounded-window metadata, grouping and no internal data", () => {
  const q = inputSchema.parse({
    query: "artificial water",
    mode: "hybrid",
    limit: 1,
  });
  const lexical = parseCandidates(
    { hits: { hits: [hit("1", 4, "same"), hit("2", 3, "same"), hit("3", 2)] } },
    "keyword",
  );
  const semantic = parseCandidates(
    { hits: { hits: [hit("3", 0.1)] } },
    "semantic",
  );
  const page = projectSearch([lexical, semantic], q, false);
  expect(page).toMatchObject({
    score_kind: "reciprocal_rank_fusion",
    grouping: "document",
    next_offset: 1,
    candidate_window: 200,
    per_leg_cap: 100,
    candidate_limit_reached: false,
    lexical_terms_empty: false,
  });
  expect(page.results[0]!.chunk_id).toBe("3");
  expect(
    projectSearch([lexical, semantic], { ...q, offset: 1 }, false).results[0]!
      .chunk_id,
  ).toBe("1");
  expect(
    projectSearch([lexical, semantic], { ...q, offset: 1 }, false).next_offset,
  ).toBeNull();
  expect(JSON.stringify(page)).not.toContain("private");
  expect(JSON.stringify(page)).not.toContain("embedding");
  expect(page.warnings.join(" ")).toContain("not exhaustive");
  const hundred = parseCandidates(
    {
      hits: { hits: Array.from({ length: 100 }, (_, i) => hit(String(i), i)) },
    },
    "keyword",
  );
  expect(
    projectSearch([hundred], { ...q, mode: "keyword" }, false)
      .candidate_limit_reached,
  ).toBe(true);
  const empty = { candidates: [], mva_filter_warning: false };
  expect(
    projectSearch([empty], { ...q, mode: "semantic" }, false).results,
  ).toEqual([]);
  expect(projectSearch([empty, semantic], q, true).lexical_terms_empty).toBe(
    true,
  );
});
