import { test, expect } from "bun:test";
import { inputSchema, buildQuery } from "../src/search";
import { lexicalTerms, buildSearchPlan } from "../src/search-plan";
test("hybrid normalization is generic and preserves numbers, names, status and negation", () => {
  expect(
    lexicalTerms(
      "How much was the proposed $12,345.67 for Acme-Harbor, and was it not approved?",
    ),
  ).toBe("proposed 12,345.67 Acme-Harbor not approved");
  expect(lexicalTerms("lined counted 2025 Council NO rejected résumé")).toBe(
    "lined counted 2025 Council NO rejected résumé",
  );
  expect(lexicalTerms("not without -12.50 +3 .25 2025a")).toBe(
    "not without -12.50 +3 .25 2025a",
  );
  expect(lexicalTerms("the and who is it?")).toBe("");
});
test("search defaults to document grouping, explicit bounded offset, fixed window and preserved keyword AND", () => {
  const q = inputSchema.parse({ query: "artificial water", limit: 2 });
  expect(q.grouping).toBe("document");
  expect(q.offset).toBe(0);
  const b = buildQuery(q, { public: "atx_documents" }, []);
  expect(b.limit).toBe(100);
  expect(b.offset).toBe(0);
  expect(b.query).toEqual({
    bool: {
      must: [
        {
          match: {
            "title,body": { query: "artificial water", operator: "and" },
          },
        },
      ],
    },
  });
  for (const extra of [
    { offset: -1 },
    { offset: 0.5 },
    { offset: 200 },
    { grouping: "sql" },
  ])
    expect(inputSchema.safeParse({ query: "water", ...extra }).success).toBe(
      false,
    );
});
test("hybrid plan uses OR+BM25 and original native semantic input, same alias and filters", () => {
  const q = inputSchema.parse({
    query: "What was proposed for artificial water?",
    mode: "hybrid",
    corpus: "public",
    kind: "agenda",
    date_from: "2025-01-01",
    limit: 2,
    offset: 2,
  });
  const plan = buildSearchPlan(q, { public: "atx_documents" }, ["agenda"]);
  expect(plan.cost).toBe(2);
  expect(plan.legs).toHaveLength(2);
  expect(plan.legs[0]!.body).toMatchObject({
    table: "atx_documents",
    limit: 100,
    offset: 0,
    options: { ranker: "bm25" },
    query: {
      bool: {
        must: [
          {
            match: {
              "title,body": {
                query: "proposed artificial water",
                operator: "or",
              },
            },
          },
          { equals: { kind: "agenda" } },
          { range: { meeting_dates: { gte: 20250101 } } },
        ],
      },
    },
  });
  expect(plan.legs[1]!.body).toMatchObject({
    table: "atx_documents",
    limit: 100,
    knn: { field: "embedding", query: q.query, k: 100 },
  });
  const empty = buildSearchPlan(
    inputSchema.parse({ query: "who is it", mode: "hybrid" }),
    { public: "atx_documents" },
    [],
  );
  expect(empty.cost).toBe(2);
  expect(empty.legs[0]!.body).toBeNull();
  expect(empty.lexical_terms_empty).toBe(true);
  expect(() =>
    buildSearchPlan(
      { ...q, offset: 100, mode: "keyword" },
      { public: "atx_documents" },
      ["agenda"],
    ),
  ).toThrow("invalid_offset");
});
