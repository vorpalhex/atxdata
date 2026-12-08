import { z } from "zod";
import { captureOriginals } from "./capture-projection";
import { SearchError } from "./admission";
import {
  dateFilterDescription,
  dateProjectionDescription,
} from "./date-semantics";
import {
  diversify,
  fuse,
  pageCandidates,
  rankCandidates,
  type Candidate,
} from "./ranking";
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    try {
      return new Date(s).toISOString().slice(0, 10) === s;
    } catch {
      return false;
    }
  });
export const inputSchema = z
  .strictObject({
    query: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((s) => Buffer.byteLength(s) <= 4096),
    mode: z.enum(["keyword", "semantic", "hybrid"]).default("keyword"),
    grouping: z.enum(["document", "chunk"]).default("document"),
    offset: z.number().int().min(0).max(199).default(0),
    corpus: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,31}$/)
      .optional(),
    limit: z.number().int().min(1).max(25).default(10),
    kind: z.string().min(1).max(64).optional(),
    date_from: date.describe(dateFilterDescription).optional(),
    date_to: date.describe(dateFilterDescription).optional(),
  })
  .refine((q) => !q.date_from || !q.date_to || q.date_from <= q.date_to);
export type SearchInput = z.infer<typeof inputSchema>;
export const sourceFields = [
  "document_id",
  "title",
  "body",
  "source_url",
  "kind",
  "meeting_dates",
  "page",
  "chunk_index",
];
function queryFilters(q: SearchInput, operator: "and" | "or") {
  const must: unknown[] = [];
  if (q.mode === "keyword")
    must.push({ match: { "title,body": { query: q.query, operator } } });
  if (q.kind) must.push({ equals: { kind: q.kind } });
  if (q.date_from || q.date_to)
    must.push({
      range: {
        meeting_dates: {
          ...(q.date_from
            ? { gte: Number(q.date_from.replaceAll("-", "")) }
            : {}),
          ...(q.date_to ? { lte: Number(q.date_to.replaceAll("-", "")) } : {}),
        },
      },
    });
  return must;
}
export function buildQuery(
  q: SearchInput,
  aliases: Record<string, string>,
  kinds: string[],
  operator: "and" | "or" = "and",
) {
  const corpus = q.corpus ?? Object.keys(aliases)[0]!;
  if (!Object.hasOwn(aliases, corpus) || (q.kind && !kinds.includes(q.kind)))
    throw new SearchError("invalid_input");
  const must = queryFilters(q, operator);
  return {
    table: aliases[corpus],
    limit: 100,
    offset: 0,
    _source: sourceFields,
    ...(must.length ? { query: { bool: { must } } } : {}),
    ...(q.mode === "semantic"
      ? { knn: { field: "embedding", query: q.query, k: 100 } }
      : {}),
    options: {
      max_query_time: 4000,
      max_matches: 1000,
      embeddings_threads: 1,
      ...(operator === "or" ? { ranker: "bm25" } : {}),
    },
  };
}
const resultSchema = z.object({
  chunk_id: z.string().max(32),
  document_id: z.string().max(256),
  capture_originals: captureOriginals,
  title: z.string().max(512),
  source_url: z.string().max(2048).nullable(),
  page: z.number().int().nonnegative(),
  chunk_index: z.number().int().nonnegative(),
  snippet: z.string().max(1200),
  kind: z.string().max(64),
  meeting_dates: z
    .array(z.number().int())
    .max(64)
    .describe(dateProjectionDescription),
  score: z.number().finite(),
});
export const outputSchema = z.object({
  score_kind: z.enum([
    "lexical_weight",
    "cosine_distance",
    "reciprocal_rank_fusion",
  ]),
  grouping: z.enum(["document", "chunk"]),
  next_offset: z.number().int().min(1).max(199).nullable(),
  candidate_window: z.union([z.literal(100), z.literal(200)]),
  per_leg_cap: z.literal(100),
  candidate_limit_reached: z.boolean(),
  mva_filter_warning: z.boolean(),
  lexical_terms_empty: z.boolean(),
  warnings: z.array(z.string().max(512)).max(4),
  results: z.array(resultSchema).max(25),
});
export const sourceSchema = z.object({
  document_id: z.string(),
  title: z.string(),
  body: z.string(),
  source_url: z.string(),
  kind: z.string(),
  meeting_dates: z.array(z.number().int()),
  page: z.number().int().nonnegative(),
  chunk_index: z.number().int().nonnegative(),
});
export const idSchema = z.union([z.string(), z.number().int().safe()]);
const hitSchema = z.object({
  _id: idSchema,
  _score: z.number().finite(),
  _knn_dist: z.number().finite().optional(),
  _source: sourceSchema,
});
// Context uses this strict envelope unchanged. Search recognizes only the
// exact scoped capability advisory below; no backend diagnostic is projected.
export const backendEnvelope = z.strictObject({
  took: z.number().finite().nonnegative().optional(),
  error: z.literal("").optional(),
  warning: z.literal("").optional(),
  warnings: z.tuple([]).optional(),
  timed_out: z.literal(false).optional(),
});
const responseSchema = backendEnvelope.extend({
  warning: z
    .union([
      z.literal(""),
      z.strictObject({
        // Absolute end assertion also rejects a trailing newline. Identifiers
        // follow the bounded safe local-member grammar, not arbitrary text.
        reason: z
          .string()
          .regex(
            /^table [a-z][a-z0-9_]{0,63}: use an explicit ANY\(\)\/ALL\(\) around a filter on MVA column(?![\s\S])/,
          ),
      }),
    ])
    .optional(),
  hits: z.object({ hits: z.array(hitSchema).max(100) }),
});
const meetingDateRange = z.object({
  range: z.object({
    meeting_dates: z
      .object({
        gte: z.number().int().optional(),
        lte: z.number().int().optional(),
      })
      .refine((range) => range.gte !== undefined || range.lte !== undefined),
  }),
});
function hasMeetingDateRange(body?: ReturnType<typeof buildQuery> | null) {
  return (
    body?.query?.bool.must.some(
      (filter) => meetingDateRange.safeParse(filter).success,
    ) ?? false
  );
}
export interface ParsedSearchLeg {
  candidates: Candidate[];
  mva_filter_warning: boolean;
}
function publicUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    return ["http:", "https:"].includes(u.protocol) &&
      !u.username &&
      !u.password &&
      raw.length <= 2048
      ? raw
      : null;
  } catch {
    return null;
  }
}
export function citation(s: z.infer<typeof sourceSchema>) {
  return {
    document_id: s.document_id.slice(0, 256),
    title: s.title.slice(0, 512),
    source_url: publicUrl(s.source_url),
    page: s.page,
    chunk_index: s.chunk_index,
    kind: s.kind.slice(0, 64),
    meeting_dates: s.meeting_dates.slice(0, 64),
  };
}
export function parseCandidates(
  raw: unknown,
  mode: "keyword" | "semantic",
  body?: ReturnType<typeof buildQuery> | null,
): ParsedSearchLeg {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) throw new SearchError("upstream_failure");
  const mva_filter_warning = typeof parsed.data.warning === "object";
  if (mva_filter_warning && !hasMeetingDateRange(body))
    throw new SearchError("upstream_failure");
  const seen = new Set<string>();
  const candidates = parsed.data.hits.hits.map((h) => {
    const score = mode === "keyword" ? h._score : h._knn_dist;
    if (score === undefined) throw new SearchError("semantic_unavailable");
    const chunk_id = String(h._id);
    if (seen.has(chunk_id)) throw new SearchError("upstream_failure");
    seen.add(chunk_id);
    return { chunk_id, source: h._source, score };
  });
  return { candidates: rankCandidates(candidates, mode), mva_filter_warning };
}
const scoreKinds = {
  keyword: "lexical_weight",
  semantic: "cosine_distance",
  hybrid: "reciprocal_rank_fusion",
} as const;
export function projectSearch(
  legs: ParsedSearchLeg[],
  q: SearchInput,
  lexical_terms_empty: boolean,
) {
  const window = q.mode === "hybrid" ? 200 : 100;
  const candidates = legs.map((leg) => leg.candidates);
  const ranked = q.mode === "hybrid" ? fuse(candidates) : candidates[0]!;
  const mva_filter_warning = legs.some((leg) => leg.mva_filter_warning);
  const pool = diversify(ranked, q.grouping);
  const page = pageCandidates(pool, q.offset, q.limit, window);
  return outputSchema.parse({
    score_kind: scoreKinds[q.mode],
    grouping: q.grouping,
    candidate_window: window,
    per_leg_cap: 100,
    candidate_limit_reached: candidates.some((leg) => leg.length === 100),
    mva_filter_warning,
    lexical_terms_empty,
    warnings: [
      "Recomputed bounded candidate window, not exhaustive; null next_offset only ends this window. Index changes/approximate semantic candidates can change pages.",
      "Scores are not confidence or numeric comparisons. Selected corpus completeness is unverified; meeting dates are not approval dates.",
      "Document grouping suppresses repeated documents and exact full-body whitespace/case duplicates within this window, not global or fuzzy duplicates. Use chunk grouping/context for other evidence.",
      ...(mva_filter_warning
        ? [
            "Known meeting-date MVA capability advisory recognized; the existing implicit inclusive ANY range semantics are retained. Meeting dates are not approval dates.",
          ]
        : []),
    ],
    next_offset: page.next_offset,
    results: page.results.map((h) => ({
      chunk_id: h.chunk_id,
      ...citation(h.source),
      snippet: h.source.body.slice(0, 1200),
      score: h.score,
    })),
  });
}
function preserveId(
  key: string,
  value: unknown,
  context?: { source?: string },
) {
  if (key === "_id" && typeof value === "number") {
    if (!context?.source || !/^\d{1,20}$/.test(context.source))
      throw new SearchError("upstream_failure");
    return context.source;
  }
  return value;
}
export async function boundedJson(
  response: Response,
  maxBytes = 262_144,
): Promise<unknown> {
  if (!response.ok || !response.body) throw new SearchError("upstream_failure");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw new SearchError("upstream_size");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  // Bun 1.3.14 implements JSON.parse reviver context.source. Preserve numeric
  // uint64 IDs before IEEE-754 rounding; other numeric metadata stays numeric.
  return JSON.parse(Buffer.concat(chunks).toString(), preserveId);
}
