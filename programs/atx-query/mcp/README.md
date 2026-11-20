# Anonymous read-only MCP search

Bun **1.3.14**, TypeScript, official `@modelcontextprotocol/server` **2.4.0**;
interoperability tests use official `@modelcontextprotocol/client` **2.4.0**.
Dependencies are exact-pinned in `package.json` and `bun.lock`.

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

`search_documents` has strict inputs: `query` is trimmed nonempty text,
at most 1024 UTF-16 units / 4096 UTF-8 bytes; `mode` is `keyword` (default) or
`semantic`; `limit` defaults to 10, maximum 25. Optional `corpus` chooses a
configured public label, not a table name. `kind` must be operator-allowlisted.
Date filters are valid inclusive ISO dates, encoded against the existing
`meeting_dates` MVA as YYYYMMDD. A **single date value** must be in the range.
There is no search pagination or offset parameter in this cut.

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
committee vote is not a council vote. The selected corpus is incomplete; missing
records/types (including standalone minutes in the current corpus) are deferred.
Neither search nor context establishes numerical comparisons, annual maxima,
citywide completeness, adoption or rejection from a missing result.

Searches use only structured Manticore `POST /search`: literal simple `match`
with AND over title/body, never `query_string`, and native `knn` on `embedding`
with the supplied text. Manticore uses the indexed model; the existing ingestion
schema uses **`Xenova/all-MiniLM-L6-v2`**, cosine similarity. There is no runtime
model selection, download endpoint, external embedding dependency or lexical
fallback when semantic search fails. Operators must pre-publish/warm a compatible
model-backed public alias with ingestion before serving traffic.

Typed results are **chunks**, not unique-document counts: chunk ID, document ID,
title, HTTP(S) source URL (otherwise null), page/chunk index, kind, meeting dates,
plain-text body-prefix snippet (maximum 1200 units), and score. `lexical_weight`
means higher is better; `cosine_distance` means lower is better. Neither is a
probability. Retrieved text is untrusted. Embeddings, provenance and physical
table names are not projected. No generic SQL, arbitrary paths/URLs, writes,
external URL fetching, or original-document retrieval is exposed.

**Original document fetching is deferred. It remains a candidate feature only;
any document returned by that future feature MUST be an unaltered original.**
Snippets are bounded extracted text, not purported original files.

## Admission, resource bounds and errors

- Exact rolling 60 seconds, initially **200 per native session / 800 global**.
  Every admitted keyword/semantic/context call costs one query (one upstream
  operation per call), including failed,
  timed-out or disconnected work. No retries or refunds.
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
- Upstream read deadline: 5 seconds; upstream body: 256 KiB; projected result:
  128 KiB (the SDK also includes text representation, so wire size can be larger,
  still bounded). Backend `max_query_time=4000`, `max_matches=1000`,
  `embeddings_threads=1`. A native model call may not immediately stop server-side
  when HTTP is cancelled; local slot release does not prove CPU has stopped.
- Search rate failures use **HTTP 200 MCP `isError: true`**, with text JSON
  `{code, retry_after_ms}`. Codes include `session_rate`, `global_rate`, `busy`,
  `startup_hold`, `upstream_timeout`, `upstream_failure`. No successful-looking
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
concurrency and retry. Service tests cover timeout/cancellation and slot release.

Docker/Caddy fixtures have been adapted to automatic sessions but are not
executed as part of this native-session change. They use unique disposable Compose
projects and volumes; the Manticore fixture downloads the native Xenova model
inside its fixture and tests keyword/native-semantic/MVA-date behavior. Neither
fixture should touch a default/operator corpus. URL-only Codex keyword and semantic
searches against real Manticore passed as described above. The adapted automated
Docker fixtures and deployed Caddy/TLS behavior remain separate verification gates. The pinned backend's implicit MVA
range form remains unchanged; explicit `any(meeting_dates)` HTTP range syntax was
previously rejected by that backend.
