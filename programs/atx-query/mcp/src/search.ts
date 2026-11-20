import { z } from "zod";
import { SearchError } from "./admission";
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
    mode: z.enum(["keyword", "semantic"]).default("keyword"),
    corpus: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,31}$/)
      .optional(),
    limit: z.number().int().min(1).max(25).default(10),
    kind: z.string().min(1).max(64).optional(),
    date_from: date.optional(),
    date_to: date.optional(),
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
function queryFilters(q: SearchInput) {
  const must: unknown[] = [];
  if (q.mode === "keyword")
    must.push({ match: { "title,body": { query: q.query, operator: "and" } } });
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
) {
  const corpus = q.corpus ?? Object.keys(aliases)[0]!;
  if (!Object.hasOwn(aliases, corpus) || (q.kind && !kinds.includes(q.kind)))
    throw new SearchError("invalid_input");
  const must = queryFilters(q);
  return {
    table: aliases[corpus],
    limit: q.limit,
    offset: 0,
    _source: sourceFields,
    ...(must.length ? { query: { bool: { must } } } : {}),
    ...(q.mode === "semantic"
      ? { knn: { field: "embedding", query: q.query, k: q.limit } }
      : {}),
    options: { max_query_time: 4000, max_matches: 1000, embeddings_threads: 1 },
  };
}
const resultSchema = z.object({
  chunk_id: z.string().max(32),
  document_id: z.string().max(256),
  title: z.string().max(512),
  source_url: z.string().max(2048).nullable(),
  page: z.number().int().nonnegative(),
  chunk_index: z.number().int().nonnegative(),
  snippet: z.string().max(1200),
  kind: z.string().max(64),
  meeting_dates: z.array(z.number().int()).max(64),
  score: z.number().finite(),
});
export const outputSchema = z.object({
  score_kind: z.enum(["lexical_weight", "cosine_distance"]),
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
const responseSchema = z.object({
  error: z.unknown().optional(),
  timed_out: z.boolean().optional(),
  hits: z.object({ hits: z.array(hitSchema).max(25) }),
});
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
export function project(
  raw: unknown,
  mode: SearchInput["mode"],
  limit: number,
) {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success || parsed.data.error || parsed.data.timed_out)
    throw new SearchError("upstream_failure");
  const results = parsed.data.hits.hits.slice(0, limit).map((h) => {
    const s = h._source;
    const score = mode === "keyword" ? h._score : h._knn_dist;
    if (score === undefined) throw new SearchError("semantic_unavailable");
    return {
      chunk_id: String(h._id),
      ...citation(s),
      snippet: s.body.slice(0, 1200),
      score,
    };
  });
  return outputSchema.parse({
    score_kind: mode === "keyword" ? "lexical_weight" : "cosine_distance",
    results,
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
