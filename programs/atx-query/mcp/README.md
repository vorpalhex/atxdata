# Anonymous read-only MCP search

Bun **1.3.14**, TypeScript, official `@modelcontextprotocol/server` **2.4.0**;
interoperability tests use official `@modelcontextprotocol/client` **2.4.0**.
Dependencies are exact-pinned in `package.json` and `bun.lock`.

Optional `get_original_document` is disabled by default. It uses the official AWS
S3 client/request presigner, a read-only schema-v1 SQLite catalog, and a separate
shared link-issuance budget; it returns metadata plus a version-pinned download
URL, not inline bytes. See [verified originals](../ORIGINALS.md) for the Python
publisher, explicit configuration/credentials, byte-integrity contract and
isolated pinned-RustFS test recipe. Existing search/context budgets are unchanged.

## Wire contract and clients

Configure only the MCP URL. `/mcp` uses the SDK's official
`WebStandardStreamableHTTPServerTransport` and `McpServer.registerTool`, targeting
handshake-era **2025-11-25**. The normal `initialize` response supplies
`Mcp-Session-Id`; standard clients automatically echo this header on subsequent
requests. There is **no separate `/session` endpoint, custom header, environment
bootstrap, API key, login or OAuth**. No handwritten JSON-RPC methods are used.

```toml
[mcp_servers.atx_query]
url = "http://127.0.0.1:9309/mcp" # use your Caddy HTTPS origin publicly
```

The installed Codex CLI's handshake-era HTTP client is the intended client path.
The native-session implementation is tested with the pinned official client and
Codex CLI **0.171.0** against a disposable real Manticore fixture. Codex was configured
with only the MCP URL: initialization issued the standard session ID, subsequent
calls carried it automatically, and both keyword and native semantic searches
succeeded. No external bootstrap, custom header or session-token environment was used.
Sessionless **2026-07-28 is deferred**, not advertised as supporting native
session identity. It requires a separate identity/admission design before support.

```ts
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
const client = new Client({ name: "civic-search", version: "1" });
await client.connect(
  new StreamableHTTPClientTransport(new URL("http://127.0.0.1:3000/mcp")),
);
console.log(await client.listTools());
const result = await client.callTool({
  name: "search_documents",
  arguments: {
    query: "public health grants",
    mode: "semantic",
    corpus: "council",
    limit: 10,
    kind: "agenda",
    date_from: "2026-01-01",
    date_to: "2026-12-31",
  },
});
await client.close();
```

Session IDs are random registry-backed UUIDs, anonymous fairness identities, **not
people or authorization**. No signing secret is required; `MCP_SESSION_SECRET`
and `MCP_SESSION_SECRET_FILE` are no longer consumed. Native session state is
in-memory, shared across requests, and lost on restart. Unknown, forged, expired,
deleted or pre-restart IDs receive HTTP **404**, allowing standard MCP session
recovery by initializing again (client-specific automatic retry behavior varies).
`DELETE /mcp` terminates the identified session. Absolute lifetime defaults to one
hour; traffic does not refresh it. Expiry is checked on access and swept every
second, closing the SDK transport and cancelling local backend work. Failed
handshakes release registry capacity; issuance attempts still cost issuance budget.
Concurrent pending handshakes reserve capacity before asynchronous work. Shutdown
cannot resurrect a pending entry. Session teardown settles pending HTTP requests.

Responses are bounded JSON. `GET /mcp` returns **405** (404 for unknown IDs), not an
unbounded SSE notification stream. No progress, Tasks, subscriptions, replay or
incremental output are offered.

## Tool and backend boundary

`search_documents` has strict inputs (unknown fields rejected):

- `query`: trimmed nonempty text, at most 1024 UTF-16 units / 4096 UTF-8 bytes.
- `mode`: `keyword` (default), `semantic`, or `hybrid`.
- `grouping`: `document` (default) or `chunk`.
- `limit`: integer default 10, range 1–25.
- `offset`: integer default 0, range 0–99 for keyword/semantic, 0–199 for hybrid.
  Offsets beyond the observed grouped pool return `invalid_offset` (except 0,
  which honestly returns empty when no candidates match).
- Optional `corpus`: configured public label, not a table name; defaults to the
  first configured label. `kind` must be operator-allowlisted, not evidence that
  any such records are actually indexed.
- Optional `date_from`, `date_to`: valid inclusive ISO meeting dates against the
  existing `meeting_dates` MVA encoded as YYYYMMDD. A **single date value** must
  satisfy the range. These are not approval/action/execution dates.

Keyword retains literal simple AND over title/body; use specific entity names or
short distinctive terms. Semantic uses the original query with native cosine
KNN; useful for paraphrases, not proof a lead is relevant. Try a specific keyword
fallback if a paraphrase misses. Hybrid uses lexical OR+BM25 plus the ORIGINAL
semantic query in two sequential backend operations, then reciprocal rank fusion
`sum(1/(60+rank))` by exact chunk ID; it does not mix raw scores. Each leg is sorted
by native score, then exact ID, before fusion; fused ties use the same total order:
1–20 digit decimal strings first by exact integer value, other strings next in
exact string order; numerically equal tokens use exact string order. Literal IDs
are preserved, not normalized. Canonical uint64 IDs never pass through floats.
Lexical weight/RRF higher is better; cosine distance lower is better. None is
confidence, a probability, or a numeric comparison of amounts in documents.

Hybrid lexical normalization tokenizes Unicode words/numbers, retaining internal
apostrophes/dots/commas/hyphens, signed numbers and leading decimals; strips trailing
sentence punctuation and currency/other separators; removes this case-insensitive
generic closed-class/request-scaffolding set only:

```text
a an the and or but if as at by for from in into of on onto to with
is am are was were be been being do does did have has had can could may might must shall should will would
i me my we our you your he him his she her it its they them their this that these those
what which who whom whose when where why how much many any some there please find show tell
```

Negation (`no`, `not`, `without`), status/entity terms, numbers and words such as
`lined`/`counted` are not special-cased away. No corpus/vendor/query-specific
rewrites, synonyms, identifiers or rank rules. This is retrieval normalization,
not reliable numerical filtering. If nothing lexical remains,
`lexical_terms_empty=true`: skip that leg rather than match-all, execute only
original semantic, and still reserve two query units. An actual leg failure
returns an error, never silent fallback or purported full hybrid success.

Every leg retrieves a FIXED 100 candidates independent of `limit`/`offset`.
Document grouping traverses the ranked/fused pool, selecting at most one
representative chunk/document and suppressing exact FULL-body duplicates after
whitespace collapse and lowercasing (empty text is not deduplicated). No prefix,
semantic or fuzzy deduplication: changed amounts, differing suffixes/statuses and
other legitimate passages remain distinct. This is bounded diversification,
not global deduplication; fewer than `limit` results is legitimate. `grouping=chunk`
retains chunks; context can read further evidence from selected documents.

Pagination slices this SAME globally ordered/diversified pool, not a backend
offset before grouping. Return fields: `score_kind`, `grouping`, `results`,
`next_offset`, `candidate_window` (100 single-mode/200 hybrid), `per_leg_cap` (100),
`candidate_limit_reached` (at least one leg returned exactly its cap),
`lexical_terms_empty`, `mva_filter_warning`, and explicit `warnings`. The cap flag is conservative,
not an asserted total or proof more matches exist. Follow non-null `next_offset`
with identical query/mode/corpus/filters/grouping; each page recomputes and is
charged anew. Repeatability/nonoverlap assumes unchanged index AND candidate
pool; approximate native KNN and index changes can change membership/order.
Null means only that this bounded pool is exhausted, NOT that all archive/city
matches were traversed. No query cache, unbounded cursor registry or completeness
claim. Out-of-range offsets are explicit errors, not fabricated empty pages.

`read_document_chunks` reads only existing indexed extracted text in the same
configured public alias. Strict inputs (unknown fields rejected):

- `document_id`: required, exactly `sha256:<64 lowercase hex>` or
  `metadata:<64 lowercase hex>` as returned by search; no chunk ID, URL or path.
- `corpus`: optional configured public label; defaults to the first configured
  label, exactly like search. Physical table names are not accepted.
- `start_chunk`: inclusive integer, default 0, range 0–4294967295.
- `limit`: integer, default 5, range 1–10.

Returns `{chunks, next_chunk}`. Each chunk contains `chunk_id` (an exact string,
including uint64 IDs), `document_id`, `title`, `source_url`, `page`, `chunk_index`,
`kind`, `meeting_dates`, `text` and `text_truncated`. No relevance score is
invented. Text is capped at 8192 UTF-16 units per chunk; `text_truncated` explicitly
indicates lost text. This endpoint cannot page within a truncated chunk.
`next_chunk` is the first unreturned chunk index (or null). Pass it verbatim as
`start_chunk` with the same corpus/document to continue; indices need not be
contiguous. There is no total or existence claim: empty chunks means no matching
indexed chunks at/after this position in this corpus. Null continuation means
no further chunk was observed by this read, not that the archive or original
file is complete. Stable keyset traversal assumes an unchanged index.

The backend request is one structured `POST /search` to the configured alias,
with `query.bool.must=[{equals:{document_id}},{range:{chunk_index:{gte:start_chunk}}}]`,
`sort:[{chunk_index:"asc"}]`, and `limit:limit+1` (one sentinel). Only the same
public citation/text source fields as search are requested; no embeddings or
provenance. Upstream mismatched document IDs, duplicate/descending/out-of-range
chunk indices are errors, not silently mixed context.

Artificial example (replace with a document ID returned by search):

```ts
const context = await client.callTool({
  name: "read_document_chunks",
  arguments: {
    corpus: "council",
    document_id: "metadata:" + "a".repeat(64),
    start_chunk: 0,
    limit: 5,
  },
});
```

Context is extracted text, not unchanged original files, and may have gaps,
flattened tables, redlines or OCR errors. Page 0 denotes metadata, not PDF page 1.
Citation URLs are supplied references, not independently verified originals and
are never fetched. Meeting dates are not approval/action/execution dates. A
proposal, authorization, execution and spending are different statuses; a
committee vote is not a council vote. Selected corpus completeness is unverified;
missing records/types are deferred, not inferred from the configured kind list.
Neither search nor context establishes numerical comparisons, annual maxima,
citywide completeness, adoption or rejection from a missing result.

Searches use only structured Manticore `POST /search`: literal simple `match`
with keyword AND or hybrid lexical OR over title/body, never `query_string`, and native `knn` on `embedding`
with the supplied text. Manticore uses the indexed model; the existing ingestion
schema uses **`Xenova/all-MiniLM-L6-v2`**, cosine similarity. There is no runtime
model selection, download endpoint, external embedding dependency or lexical
fallback when semantic search fails. Operators must pre-publish/warm a compatible
model-backed public alias with ingestion before serving traffic.

Typed results are representative **chunks**, not corpus document counts: chunk ID, document ID,
title, HTTP(S) source URL (otherwise null), page/chunk index, kind, meeting dates,
plain-text body-prefix snippet (maximum 1200 units), and score. `lexical_weight`
means higher is better; `cosine_distance` means lower is better;
`reciprocal_rank_fusion` means higher fused rank weight is better. None is a
probability. Retrieved text is untrusted. Embeddings, provenance and physical
table names are not projected. No generic SQL, arbitrary paths/URLs, writes or
source-URL fetching is exposed. Snippets are bounded extracted text, not purported
original files. Optional `get_original_document` is separate from these text tools:
it issues a version-pinned link only for explicitly published, corpus-allowlisted,
verified unchanged archived bytes. It is disabled by default. See
[verified originals](../ORIGINALS.md) for its independent budget and configuration.

## Admission, resource bounds and errors

- Exact rolling 60 seconds, initially **200 per native session / 800 global**.
  Every admitted keyword/semantic/context call costs one query (one upstream
  operation per call). Hybrid atomically reserves two units against BOTH budgets
  before ANY upstream operation, holds the same slot across both SEQUENTIAL legs,
  and retains both units even if cancelled/failed before leg two or lexical
  normalization leaves no terms (then only semantic runs). No partial debit on
  rejection, retries, refunds or parallel leg fanout. Configured session/global
  limit below two returns permanent `query_cost_exceeds_limit` with zero retry
  delay, not a fictitious finite wait. Aggregate `admitted` counts reserved units;
  `completed` counts logical calls and `modes` counts logical search calls.
- One shared `SearchService`/admission authority serves all transports. Synchronous
  check-and-record checks both budgets and the **one backend search slot**
  together. No await in that critical section and **no search queue**.
  Rejections consume neither query counter. Expire timestamps at or before now−60s.
- Counts and capacity are bounded; active histories are never evicted to make
  room. Session initialization defaults to 120 reservations/minute and 4096 live
  registry entries, including pending handshakes. The lifetime is independently
  one hour. DELETE/expiry/reinitialization do not erase the global query history.
  Creating a new session can bypass per-session fairness, never the global ceiling.
- A **60-second startup hold** closes search admission/readiness after restart,
  protecting lost in-memory global history. Discovery/initialization still work.
  Never disable this outside disposable tests.
- Request bodies: 16 KiB; HTTP handlers: at most 32 in flight; all HTTP traffic:
  6000 requests per rolling minute. Issuance and cheap limits have distinct state.
  Bun has a 10-second idle timeout; ingress must separately bound connections,
  headers, body-read deadlines and public abuse. This is not a volumetric defense.
- Total operation deadline: 5 seconds across BOTH hybrid legs, not per-leg resets.
  Search upstream body: **2 MiB per leg** (raised from 256 KiB for fixed 100-hit
  candidates); at most 4 MiB read across a full hybrid, sequentially. Context
  upstream body remains 256 KiB. Oversized/invalid/partial backend responses
  fail explicitly; no silent clipping or retries. The strict envelope accepts
  `took` (optional nonnegative finite number), `timed_out` (absent/false), `hits`,
  and absent/empty diagnostics (`error:""`, `warning:""`, `warnings:[]`).
  There is ONE narrow search-only exception: an exact `warning` object with ONLY
  `reason` matching `table <safe_identifier>: use an explicit ANY()/ALL() around a filter on MVA column`,
  where the identifier is `[a-z][a-z0-9_]{0,63}`, and the actual validated search
  leg contains a nonempty `range.meeting_dates` filter. No prefixes/suffixes,
  trailing newlines, extra object fields, warning arrays, string equivalents or
  combined messages qualify. The pinned backend emits this capability advisory
  on valid results, including empty results; it does not alone mean partial
  work. Existing-data point/gap probes support keeping the proven implicit
  inclusive ANY range. Explicit quantifier field forms fail on the pinned
  backend and modifiers are ignored, so no unverified replacement syntax is used.
  A typed parsed leg carries `mva_filter_warning`; public search output aggregates
  this boolean and adds ONE generic meeting-date capability caveat, never the
  raw reason or internal table name. False means no recognized advisory was
  observed, not a guarantee of corpus completeness. Context has no MVA filter
  and admits NO such exception. Unknown/partial/timeout/malformed diagnostics,
  extra/combined warnings, errors and unknown top-level fields still fail as
  sanitized `upstream_failure`, even when the known advisory is also present.
  A rejected first hybrid leg prevents leg two; either rejection retains both
  reserved units and releases the local slot. The exception changes no query
  budgets, sequencing, deadline, upstream bytes, candidate or output caps.
  Future envelope extensions continue to fail closed.
  Projected result remains
  128 KiB (the SDK also includes text representation, so wire size can be larger,
  still bounded). Backend `max_query_time=4000`, `max_matches=1000`,
  `embeddings_threads=1`. A native model call may not immediately stop server-side
  when HTTP is cancelled; local slot release does not prove CPU has stopped.
- Search rate failures use **HTTP 200 MCP `isError: true`**, with text JSON
  `{code, retry_after_ms}`. Codes include `session_rate`, `global_rate`, `busy`,
  `startup_hold`, `upstream_timeout`, `upstream_failure`, `upstream_size`,
  `output_size`, `invalid_offset`, `query_cost_exceeds_limit`. No successful-looking
  empty result is substituted. Retry time is the maximum wait required by the
  blocking windows. Cheap HTTP/issuance/capacity limits use HTTP 429 plus
  `Retry-After`; busy HTTP uses 503. Invalid SDK schemas/protocol envelopes retain
  SDK error semantics. Invalid native session IDs are HTTP 404, not tool errors.
- Backend errors are sanitized. Application logs contain startup/shutdown and
  aggregate counters only, not queries, IPs, session IDs, source text or provenance.
  `app.stats()` exposes aggregate counters internally, not a public metrics route.

**Exactly one process/worker/replica and one admission authority are supported.**
No autoscaling, overlapping rolling deployment, second search route, or cluster
limiter claim. Deployment must enforce this: the application cannot detect a
second container elsewhere. Add shared atomic durable accounting before scaling.

## Run and configuration

```sh
bun install --frozen-lockfile
MCP_PUBLIC_ALIASES=council=atx_documents \
MANTICORE_URL=http://127.0.0.1:9308 bun start
```

| Variable                                          | Default / requirement                                                   |
| ------------------------------------------------- | ----------------------------------------------------------------------- |
| `MCP_PUBLIC_ALIASES`                              | Required comma list `public_label=published_alias`; max 16              |
| `MANTICORE_URL`                                   | `http://manticore:9308`; HTTP(S) origin only, no credentials/path/query |
| `MCP_HOST`, `MCP_PORT`                            | `127.0.0.1`, `3000`; image sets host `0.0.0.0`                          |
| `MCP_ALLOWED_HOSTS`                               | `localhost,127.0.0.1`; hostnames without ports                          |
| `MCP_ALLOWED_ORIGINS`                             | Empty; **exact full origins**, e.g. `https://search.example.org`        |
| `MCP_SESSION_RATE_LIMIT`, `MCP_GLOBAL_RATE_LIMIT` | `200`, `800`; positive bounded integers                                 |
| `MCP_STARTUP_HOLD_MS`                             | `60000`, minimum production hold 60000                                  |
| `MCP_TEST_ALLOW_SHORT_HOLD`                       | Unset; `1` permits shorter disposable-test hold                         |
| `MCP_SESSION_TTL_MS`                              | `3600000`; 60000–86400000, absolute monotonic lifetime                  |
| `MCP_ISSUE_LIMIT`, `MCP_MAX_SESSIONS`             | `120`, `4096`                                                           |
| `MCP_TIMEOUT_MS`, `MCP_HTTP_LIMIT`                | `5000`, `6000`                                                          |
| `MCP_PUBLIC_KINDS`                                | `agenda,minutes,backup,transcript`; comma list                          |

No-Origin requests are supported for non-browser clients. An Origin, if supplied,
must exactly match the configured allowlist. Forwarded host/IP/origin headers
are never trusted. Caddy must preserve the public Host; configure it in the host
allowlist, terminate TLS at Caddy, and bind the frontend to loopback/private
networking. Only `/mcp` should be public. CORS preflight support is not added.
When adding a public hostname, retain `127.0.0.1` in `MCP_ALLOWED_HOSTS`: the
container healthcheck requests `http://127.0.0.1:3000/readyz` through the same Host
validation. For example, use `localhost,127.0.0.1,search.example.org`, not only
`search.example.org`. Otherwise the healthcheck fails and dependent Caddy cannot
start.

Keep Manticore private. Only allowlist corpora approved for public use.

`GET /healthz` is local liveness. `GET /readyz` requires startup hold completion
and a reachable configured schema. Checks are coalesced and cached five seconds;
read-only DESCRIBE inspects allowlisted aliases and up to four validated local
members of a distributed alias. It never creates tables, queries vectors, fetches
documents or downloads models. It checks types, **not native model quality,
warmness or availability**; ingestion verification remains required.
SIGINT/SIGTERM close readiness, abort active reads and close the SDK/server.

## Verification

Run sequentially; integration fixtures are opt-in:

```sh
bun run typecheck
bun test
# Explicitly authorized container environment only:
ATX_MCP_DOCKER_TESTS=1 bun test test/manticore.integration.test.ts
ATX_MCP_CADDY_TESTS=1 bun test test/caddy.integration.test.ts
```

`native.test.ts` proves a default official client searches using only a URL.
`transport.test.ts` uses a **deterministic loopback HTTP upstream, not Manticore**,
real Bun HTTP, and the official client to prove 2025-11-25 discovery, automatic
native headers, exactly 200/800 admissions, and cancellation without refund.
Lifecycle regressions cover forged/unknown/expired/deleted/restarted IDs, bounded
issuance/capacity, initialization/shutdown races, failed handshake cleanup,
DELETE during active work and a global ceiling surviving native-session recreation.
Pure admission tests cover monotonic rolling boundaries, reductions, hold,
concurrency and retry, including atomic two-unit reservations and exact cost-two
retry diagnostics. Service tests cover total hybrid deadline, sequential legs,
failure/cancellation in either leg, no refunds or second leg after first-leg
cancellation, exact upstream byte boundaries and projected-output bounds.
`survivor-behavior.test.ts` exercises the public service with valid bounded
fixtures measured at exactly 128 KiB (accepted) and one byte above (rejected),
plus readiness failure/cache boundaries, elapsed latency and citation URL bounds.
These projected-byte checks precede SDK text/structured duplication. Pure ranking tests
cover native sorting/uint64 ties, RRF, full-body diversity versus differing
suffixes/amounts/statuses, chunk grouping and bounded pages. `hybrid-native.test.ts`
uses a clearly artificial loopback fixture (not real Manticore) for official SDK
discovery, stable repeated/next/last diversified pages, context and shared costs.
These tests are implementation evidence, not deployed-corpus relevance or final
Terra acceptance; parent owns pinned-backend/deployment/independent verification.

Docker/Caddy fixtures have been adapted to automatic sessions but are not
executed as part of this native-session change. They use unique disposable Compose
projects and volumes; the Manticore fixture downloads the native Xenova model
inside its fixture and tests keyword/native-semantic/MVA-date behavior. Neither
fixture should touch a default/operator corpus. URL-only Codex keyword and semantic
searches against real Manticore passed as described above. The adapted automated
Docker fixtures and deployed Caddy/TLS behavior remain separate verification gates. The pinned backend's implicit MVA
range form remains unchanged; explicit `any(meeting_dates)` HTTP range syntax was
previously rejected by that backend.
