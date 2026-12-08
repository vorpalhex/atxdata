import { buildQuery, type SearchInput } from "./search";
import { SearchError } from "./admission";
// Closed-class English words plus four generic request-scaffolding words.
// Negation, entities, status/action words and numbers are deliberately retained.
const stopwords = new Set(
  (
    "a an the and or but if as at by for from in into of on onto to with " +
    "is am are was were be been being do does did have has had can could may might must shall should will would " +
    "i me my we our you your he him his she her it its they them their this that these those " +
    "what which who whom whose when where why how much many any some there please find show tell"
  ).split(" "),
);
export function lexicalTerms(query: string) {
  const tokens =
    query.match(/[+-]?(?:\.\d|[\p{L}\p{N}])[\p{L}\p{N}\p{M}'’.,-]*/gu) ?? [];
  return tokens
    .map((token) => token.replace(/[.,-]+$/, ""))
    .filter((token) => !stopwords.has(token.toLowerCase()))
    .join(" ");
}
export interface SearchLeg {
  mode: "keyword" | "semantic";
  body: ReturnType<typeof buildQuery> | null;
}
export interface SearchPlan {
  cost: number;
  legs: SearchLeg[];
  lexical_terms_empty: boolean;
}
export function buildSearchPlan(
  q: SearchInput,
  aliases: Record<string, string>,
  kinds: string[],
): SearchPlan {
  const window = q.mode === "hybrid" ? 200 : 100;
  if (q.offset >= window) throw new SearchError("invalid_offset");
  if (q.mode !== "hybrid")
    return {
      cost: 1,
      legs: [{ mode: q.mode, body: buildQuery(q, aliases, kinds) }],
      lexical_terms_empty: false,
    };
  const lexical = lexicalTerms(q.query);
  // Validate the alias/kind even when the lexical leg contains no content.
  const semantic = buildQuery({ ...q, mode: "semantic" }, aliases, kinds);
  return {
    cost: 2,
    lexical_terms_empty: lexical.length === 0,
    legs: [
      {
        mode: "keyword",
        body: lexical
          ? buildQuery(
              { ...q, query: lexical, mode: "keyword" },
              aliases,
              kinds,
              "or",
            )
          : null,
      },
      { mode: "semantic", body: semantic },
    ],
  };
}
