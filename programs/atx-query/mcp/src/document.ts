import { z } from "zod";
import { captureOriginals } from "./capture-projection";
import { SearchError } from "./admission";
import { dateProjectionDescription } from "./date-semantics";
import {
  backendEnvelope,
  citation,
  idSchema,
  sourceFields,
  sourceSchema,
} from "./search";
const chunkIndex = z.number().int().min(0).max(4_294_967_295);
export const documentInput = z.strictObject({
  document_id: z.string().regex(/^(?:sha256|metadata):[a-f0-9]{64}$/),
  corpus: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,31}$/)
    .optional(),
  start_chunk: chunkIndex.default(0),
  limit: z.number().int().min(1).max(10).default(5),
});
type DocumentInput = z.infer<typeof documentInput>;
export const documentOutput = z.object({
  chunks: z
    .array(
      z.object({
        chunk_id: z.string().max(32),
        document_id: z.string().max(256),
        capture_originals: captureOriginals,
        title: z.string().max(512),
        source_url: z.string().max(2048).nullable(),
        page: z.number().int().nonnegative(),
        chunk_index: chunkIndex,
        kind: z.string().max(64),
        meeting_dates: z
          .array(z.number().int())
          .max(64)
          .describe(dateProjectionDescription),
        text: z.string().max(8192),
        text_truncated: z.boolean(),
      }),
    )
    .max(10),
  next_chunk: chunkIndex.nullable(),
});
const responseSchema = backendEnvelope.extend({
  hits: z.object({
    hits: z
      .array(
        z.object({
          _id: idSchema,
          _source: sourceSchema.extend({ chunk_index: chunkIndex }),
        }),
      )
      .max(11),
  }),
});
export function buildDocumentQuery(
  q: DocumentInput,
  aliases: Record<string, string>,
) {
  const corpus = q.corpus ?? Object.keys(aliases)[0]!;
  if (!Object.hasOwn(aliases, corpus)) throw new SearchError("invalid_input");
  return {
    table: aliases[corpus],
    limit: q.limit + 1,
    _source: sourceFields,
    query: {
      bool: {
        must: [
          { equals: { document_id: q.document_id } },
          { range: { chunk_index: { gte: q.start_chunk } } },
        ],
      },
    },
    sort: [{ chunk_index: "asc" }],
    options: { max_query_time: 4000, max_matches: 1000 },
  };
}
type DocumentHit = z.infer<typeof responseSchema>["hits"]["hits"][number];
function validateContext(hits: DocumentHit[], q: DocumentInput) {
  if (hits.length > q.limit + 1) throw new SearchError("upstream_failure");
  let previous = q.start_chunk - 1;
  for (const h of hits) {
    if (
      h._source.document_id !== q.document_id ||
      h._source.chunk_index <= previous
    )
      throw new SearchError("upstream_failure");
    previous = h._source.chunk_index;
  }
}
export function projectDocument(raw: unknown, q: DocumentInput) {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) throw new SearchError("upstream_failure");
  const hits = parsed.data.hits.hits;
  validateContext(hits, q);
  return documentOutput.parse({
    chunks: hits.slice(0, q.limit).map((h) => ({
      chunk_id: String(h._id),
      ...citation(h._source),
      text: h._source.body.slice(0, 8192),
      text_truncated: h._source.body.length > 8192,
    })),
    next_chunk: hits[q.limit]?._source.chunk_index ?? null,
  });
}
