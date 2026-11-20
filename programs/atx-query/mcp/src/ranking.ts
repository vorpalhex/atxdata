import type { z } from "zod";
import type { sourceSchema } from "./search";
import { SearchError } from "./admission";
export interface Candidate {
  chunk_id: string;
  score: number;
  source: z.infer<typeof sourceSchema>;
}
function compareIds(left: string, right: string) {
  const leftDecimal = /^\d{1,20}$/.test(left);
  const rightDecimal = /^\d{1,20}$/.test(right);
  // Category order prevents numeric/string comparison cycles. Literal tokens
  // remain unchanged, including leading zeros and nonnumeric fixture IDs.
  if (leftDecimal !== rightDecimal) return leftDecimal ? -1 : 1;
  if (leftDecimal) {
    const a = BigInt(left),
      b = BigInt(right);
    if (a !== b) return a < b ? -1 : 1;
  }
  return left < right ? -1 : Number(left > right);
}
export function rankCandidates(
  hits: Candidate[],
  mode: "keyword" | "semantic",
) {
  const direction = mode === "semantic" ? 1 : -1;
  return [...hits].sort(
    (a, b) =>
      direction * (a.score - b.score) || compareIds(a.chunk_id, b.chunk_id),
  );
}
export function fuse(legs: Candidate[][]) {
  const combined = new Map<string, Candidate>();
  for (const leg of legs)
    for (const [index, hit] of leg.entries()) {
      const current = combined.get(hit.chunk_id) ?? { ...hit, score: 0 };
      current.score += 1 / (60 + index + 1);
      combined.set(hit.chunk_id, current);
    }
  return rankCandidates([...combined.values()], "keyword");
}
export function diversify(hits: Candidate[], grouping: "document" | "chunk") {
  if (grouping === "chunk") return hits;
  const documents = new Set<string>(),
    bodies = new Set<string>();
  return hits.filter((hit) => {
    const body = hit.source.body.trim().replace(/\s+/g, " ").toLowerCase();
    if (documents.has(hit.source.document_id) || (body && bodies.has(body)))
      return false;
    documents.add(hit.source.document_id);
    if (body) bodies.add(body);
    return true;
  });
}
export function pageCandidates(
  hits: Candidate[],
  offset: number,
  limit: number,
  window: number,
) {
  if (!Number.isInteger(offset) || offset < 0 || offset >= window)
    throw new SearchError("invalid_offset");
  if (offset > 0 && offset >= hits.length)
    throw new SearchError("invalid_offset");
  const results = hits.slice(offset, offset + limit);
  const end = offset + results.length;
  return { results, next_offset: end < hits.length ? end : null };
}
