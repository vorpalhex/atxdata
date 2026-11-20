import { test, expect } from "bun:test";
import {
  fuse,
  rankCandidates,
  diversify,
  pageCandidates,
  type Candidate,
} from "../src/ranking";
test("mixed numeric/nonnumeric tie order is identical for every permutation", () => {
  function permutations(values: string[]): string[][] {
    if (!values.length) return [[]];
    return values.flatMap((value, index) =>
      permutations(values.filter((_, i) => i !== index)).map((rest) => [
        value,
        ...rest,
      ]),
    );
  }
  const expected = ["02", "2", "10", "1a", "z"];
  for (const order of permutations(expected)) {
    for (const mode of ["keyword", "semantic"] as const)
      expect(
        rankCandidates(
          order.map((id) => candidate(id, 1)),
          mode,
        ).map((h) => h.chunk_id),
      ).toEqual(expected);
    expect(
      fuse([order.map((id) => candidate(id, 1))]).map((h) => h.chunk_id),
    ).toEqual(order);
  }
});
test("page clipping respects the last single and hybrid candidate boundaries", () => {
  const hits = Array.from({ length: 200 }, (_, i) =>
    candidate(String(i), 200 - i),
  );
  expect(pageCandidates(hits, 199, 25, 200)).toEqual({
    results: [hits[199]!],
    next_offset: null,
  });
  expect(pageCandidates(hits.slice(0, 100), 99, 25, 100)).toEqual({
    results: [hits[99]!],
    next_offset: null,
  });
  expect(pageCandidates(hits, 0, 25, 200).results).toHaveLength(25);
  expect(() => pageCandidates(hits, 200, 25, 200)).toThrow("invalid_offset");
});
test("nonnumeric IDs and numerically equal ID strings have deterministic exact-string tie ordering", () => {
  expect(
    rankCandidates([candidate("z", 1), candidate("a", 1)], "keyword").map(
      (h) => h.chunk_id,
    ),
  ).toEqual(["a", "z"]);
  expect(
    rankCandidates([candidate("1", 1), candidate("01", 1)], "keyword").map(
      (h) => h.chunk_id,
    ),
  ).toEqual(["01", "1"]);
});
const candidate = (
  chunk_id: string,
  score: number,
  document_id = `doc-${chunk_id}`,
  body = `body ${chunk_id}`,
): Candidate => ({
  chunk_id,
  score,
  source: {
    document_id,
    body,
    title: "Artificial",
    source_url: "https://example.org",
    kind: "agenda",
    meeting_dates: [],
    page: 0,
    chunk_index: 0,
  },
});
test("native score sorting and exact uint64 tie-break precede RRF without raw score mixing", () => {
  const lexical = rankCandidates(
    [
      candidate("18446744073709551615", 9),
      candidate("9", 9),
      candidate("2", 1),
    ],
    "keyword",
  );
  expect(lexical.map((h) => h.chunk_id)).toEqual([
    "9",
    "18446744073709551615",
    "2",
  ]);
  const semantic = rankCandidates(
    [candidate("3", 0.8), candidate("2", 0.1), candidate("9", 0.2)],
    "semantic",
  );
  expect(semantic.map((h) => h.chunk_id)).toEqual(["2", "9", "3"]);
  const fused = fuse([lexical, semantic]);
  expect(fused.map((h) => h.chunk_id)).toEqual([
    "9",
    "2",
    "18446744073709551615",
    "3",
  ]);
  expect(fused[0]!.score).toBeCloseTo(1 / 61 + 1 / 62, 12);
  expect(fused[1]!.score).toBeCloseTo(1 / 63 + 1 / 61, 12);
  expect(
    fuse([[candidate("12", 900)], [candidate("2", 0.01)]]).map(
      (h) => h.chunk_id,
    ),
  ).toEqual(["2", "12"]);
});
test("document grouping deduplicates full normalized bodies, not prefixes or changed amounts/status", () => {
  const tail = "prefix ".repeat(300);
  const hits = [
    candidate("1", 10, "same", "First"),
    candidate("2", 9, "same", "Different chunk"),
    candidate("3", 8, "other", "  first\n"),
    candidate("4", 7, "four", tail + "$10 proposed"),
    candidate("5", 6, "five", tail + "$20 proposed"),
    candidate("6", 5, "six", tail + "$10 approved"),
  ];
  expect(diversify(hits, "document").map((h) => h.chunk_id)).toEqual([
    "1",
    "4",
    "5",
    "6",
  ]);
  expect(diversify(hits, "chunk")).toEqual(hits);
  expect(
    diversify(
      [candidate("7", 1, "seven", ""), candidate("8", 0, "eight", " ")],
      "document",
    ),
  ).toHaveLength(2);
});
test("pagination slices the globally diversified pool; explicit bounds and bounded exhaustion", () => {
  const pool = diversify(
    [
      candidate("1", 4, "one"),
      candidate("2", 3, "one"),
      candidate("3", 2),
      candidate("4", 1),
    ],
    "document",
  );
  const first = pageCandidates(pool, 0, 2, 100);
  expect(first.results.map((h) => h.chunk_id)).toEqual(["1", "3"]);
  expect(first.next_offset).toBe(2);
  expect(pageCandidates(pool, first.next_offset!, 2, 100)).toEqual({
    results: [pool[2]!],
    next_offset: null,
  });
  expect(pageCandidates(pool, 0, 2, 100)).toEqual(first);
  expect(pageCandidates([], 0, 2, 100)).toEqual({
    results: [],
    next_offset: null,
  });
  for (const offset of [-1, 0.1, 3, 100, 200])
    expect(() => pageCandidates(pool, offset, 2, 100)).toThrow(
      "invalid_offset",
    );
});
