# Anonymous MCP frontend for Manticore

Implementation design. AI-assisted; intent: expose bounded, read-only civic-document search through MCP while keeping Manticore and ingestion private. Original document fetching is a candidate feature but may be cut for initial versions - any document we return MUST be an unaltered original.

## Decisions

- Anonymous access: no accounts, OAuth flow, API keys or authorization broker in this iteration. Only explicitly public corpora may be exposed.
- Per anonymous application session: **200 admitted backend-query units in any rolling 60 seconds**. The goal of the anonymous session rate limit is to prevent accidental over-use by a normally well meaning client, not as a defense mechanism.
- Across all sessions and clients: **800 admitted backend-query units in any rolling 60 seconds**. This is the global stability chokepoint to prevent the machine being locked up.
- Both limits are configurable, independently enforced admission limits, not throughput targets or capacity guarantees. Lowering them must require configuration changes, not source edits.
- Keyword search, semantic search and indexed context reads each reserve one unit. Hybrid search reserves two units atomically for its sequential lexical and semantic legs; a new page is a new charged invocation. Failed/cancelled work retains its reservation. An empty normalized lexical leg is explicitly flagged and skipped, but the hybrid reservation remains two. No batch-search interface in v1.
- No writes, ingestion tools, arbitrary SQL, table management, unrestricted document retrieval, external URL fetching.

## Existing foundation

`programs/atx-query/compose.yaml` runs pinned Manticore with persistent storage and bounded CPU/RAM. HTTP binds to loopback; MySQL is internal to the Compose network. Preserve those boundaries. Use Caddy in front of the MCP to enable SSL, hardening, etc.

Ingestion publishes a stable distributed-table alias, normally `atx_documents`, after validating an immutable snapshot. Search should target an operator-configured allowlist of aliases, not arbitrary names supplied by callers. Alias publication remains ingestion's responsibility.

The indexed schema includes `title`, `body`, `document_id`, `source_url`, `kind`, `meeting_dates`, `page`, `chunk_index`, provenance and a model-backed embedding column. Existing integration tests demonstrate keyword queries, native text-to-vector KNN queries and meeting-date filters. The Bun MCP frontend serves this schema through a bounded read-only search service.

The ingestion `Manticore` client has write methods and a long ingestion timeout. Do not expose it through a generic RPC wrapper or use its timeout as the public serving default.

## Architecture

```text
MCP client
  -> deployment HTTPS ingress (Caddy)
  -> anonymous MCP frontend
       bounded body / origin and protocol validation
       anonymous session validation
       atomic per-session + global query admission
       bounded concurrency and query deadline
       typed read-only search service
  -> Manticore HTTP on the private Compose network
       allowlisted published alias only
```

Keep MCP translation, admission policy and Manticore query construction separate. An eventual ordinary HTTP API should call the same typed search service and the same global limiter, rather than create a second budget.

Implement the frontend in **Bun/TypeScript**, using the official TypeScript MCP SDK and a small isolated runtime dependency set under `programs/atx-query/mcp/`. Python remains the ingestion/model pipeline. Share the published index schema and representative fixtures across that boundary, not imports from ingestion internals. Manticore performs query embedding inference; the frontend does not need Python’s extraction/model dependencies. Verify the pinned SDK on Bun with real Streamable HTTP client round trips before treating runtime compatibility as established.

## Protocol and the meaning of “session”

Use Streamable HTTP at `/mcp`, targeting handshake-era **2025-11-25** with the official SDK's stateful HTTP transport. Codex connects using only this MCP URL. There is no separate `/session` endpoint, custom `X-Search-Session` header, login, API key or token bootstrap script.

1. The client sends standard MCP `initialize`.
2. The server creates a cryptographically random session identifier and returns it in the standard `Mcp-Session-Id` response header. The SDK/client carries it on subsequent requests automatically.
3. That native session identifier is the per-session limiter key. One shared admission authority applies the global ceiling across all live sessions. Reopening HTTP connections without ending the session does not reset the counter.
4. Unknown, deleted, expired or pre-restart session identifiers receive the standard HTTP 404 session-not-found response, not a silently minted replacement during a tool call. The client reinitializes through MCP when it needs a new session. DELETE terminates a native session.
5. Session creation, lifetime and registry size are bounded. Default lifetime is one hour, independently of the rolling 60-second query window. Session IDs are anonymous fairness identities, not authenticated users or private-data permissions. Never log them.

The sessionless `2026-07-28` protocol is deliberately deferred for this endpoint: it cannot provide the standard automatic session flow this client integration requires. Do not advertise modern support with an undocumented extra bootstrap requirement.

Anonymous clients can initialize new sessions or distribute traffic. The per-session limit prevents accidental overuse by cooperative clients, not Sybil attacks. New sessions never reset the global query history. Do not describe this as a per-person guarantee. Do not trust forwarded IP headers from arbitrary callers.

## Query-admission semantics

Use exact rolling-window accounting, initially in one frontend process. An injectable monotonic clock makes time-window tests deterministic.

Within one critical section:

1. Expire admissions at or before `now - 60 seconds`.
2. Check session and global counters together against the complete operation cost (one or two units).
3. Admit only if the whole reservation fits both configured ceilings and a query execution slot is available; record the complete reservation in both counters atomically before any upstream work.
4. Otherwise reject without contacting Manticore. A rejection consumes neither query budget. Concurrency exhaustion is a separate overload condition, not a false rate-limit response.

The admitted query counts even if the upstream times out, fails or the client disconnects. Do not refund expensive work or automatically retry it against Manticore. Input/schema errors rejected before admission do not count. Discovery, health and cheap protocol methods do not spend query units, but still have bounded request sizes and separate cheap-request/connection admission controls. Indexed document-context reads are not exempt: they share search admission and spend one unit.

The 201st same-session unit and the 801st aggregate unit within the window must be rejected, including concurrent arrivals. A two-unit hybrid reservation cannot spend the final single remaining unit or partially debit either budget. A configured ceiling below two makes hybrid permanently unavailable; report that limitation rather than inventing a finite retry. Compute retry timing from the window(s) that actually block admission; both may apply. Expose a protocol-compatible, machine-readable rate-limit failure with retry information, without returning raw backend errors. Confirm the SDK's HTTP 429 versus MCP tool-error handling against the selected transport/client; document and test the chosen wire response. Do not produce a successful-looking empty search result.

Maintain bounded session state. Expire inactive entries only when removing them cannot reset a live 60-second budget. When capacity is exhausted, refuse new admissions rather than evicting active counters and bypassing enforcement.

### Deployment invariant

V1 has **one admission authority and one frontend worker**. Every admitted search traverses it. In-process counters are not a cluster-wide limiter; multiple workers, replicas, direct alternative search routes or rolling deployments with overlap would multiply the ceiling.

If multiple replicas are required, introduce an explicitly shared atomic store before scaling. Its operation must check/update both limits atomically; independent per-worker counters and check-then-increment sequences are unacceptable. Prefer existing deployment infrastructure if available, rather than introducing Redis by default.

In-memory history is lost on restart. For the initial single-worker implementation, hold query admission closed for 60 seconds after startup so restarting cannot immediately replenish a spent global window. Native sessions are process-local and become unknown after restart; clients reinitialize through MCP. No signing key is required, and the full-window admission hold protects the lost global history. These choices trade startup availability for an honest ceiling; a shared durable limiter is the alternative.

## Current tool contract

`search_documents`:

- `query`: nonempty bounded text; no raw SQL or unescaped query-language operators.
- `mode`: `keyword` (default literal AND), `semantic`, or `hybrid`. Hybrid combines generic English-normalized lexical OR/BM25 and the original native semantic query using chunk-ID reciprocal rank fusion with constant 60; it does not mix raw lexical scores with distances or perform numeric comparison.
- `limit`: default 10, maximum 25.
- Optional bounded filters: configured public corpus, document kind and meeting-date range. Query construction must respect the existing `meeting_dates` representation; do not invent a separate timestamp field.
- Each leg fetches a fixed maximum of 100 candidates, independent of page size/offset. Grouping defaults to one representative chunk per document; explicit chunk grouping preserves granular results. Document grouping also suppresses exact full-body whitespace/case duplicates, not fuzzy changes to amounts or votes.
- Offset pagination follows global ranking/fusion/diversification, with offsets below 100 for single-mode and below 200 for hybrid. Return `next_offset` and explicit candidate-window/cap metadata. Null continuation exhausts only that bounded window, not all corpus matches. Reject invalid/out-of-pool offsets. Approximate semantic candidates and alias updates can change pages; do not promise snapshot-stable traversal.

Return typed, bounded results: stable chunk/document identifiers, title, source URL, page/chunk location, plain-text snippet and relevant date/kind metadata. Label lexical weight, semantic distance or reciprocal-rank-fusion score; none is confidence or a probability. Results are representative chunks (document grouping) or individual chunks, not an exhaustive count of documents or contracts. Do not return embeddings, internal physical table names, filesystem paths or unrestricted raw provenance.

Allowlisted aliases and filter identifiers come from server configuration. Use Manticore's supported structured HTTP search surface where it covers the contract; otherwise use narrowly scoped query builders with independently tested value escaping and identifier validation. SQL string escaping alone does not neutralize full-text query syntax. Native semantic search uses the published embedding model; no request-time model selection or download triggers.

`read_document_chunks` accepts a configured corpus and a strict `sha256:`/`metadata:` document identity, an inclusive `start_chunk` and limit (default five, maximum ten). It returns bounded indexed extracted text with citation metadata, `text_truncated` and the first unreturned `next_chunk` sentinel or null. Text is capped at 8192 UTF-16 units per chunk; page zero denotes metadata. Context chunks can overlap and must not be blindly concatenated into a purported original. It uses the same admission, backend slot, deadline and cancellation path as search. Unknown valid-form document IDs return honest empty context within the selected corpus. No caller-controlled physical table names, paths, fetch URLs or raw provenance are exposed.

Original-document retrieval is a candidate follow-up, not required for this bounded extracted-text interface. If enabled, resolve a document identifier only through an allowlisted manifest of public originals, verify the expected content hash, and return the original bytes without conversion, OCR substitution, watermarks or rewriting. Do not accept an arbitrary filesystem path or URL. Enforce separate byte, transfer-concurrency and request budgets; the search-query limit alone cannot bound download load. Caddy may serve controlled file routes only if they retain that verified identity and access boundary.

Tool metadata declares read-only behavior, but the implementation—not the annotation—must enforce it. Treat retrieved text as untrusted content and avoid mixing it into protocol instructions.

## Resource and operational limits

The existing search container has a small CPU/RAM allocation; these request ceilings do not establish that it can sustain them. Use one locally awaited backend slot, no unbounded queue, a bounded total invocation deadline, bounded body/query lengths and bounded output bytes. Hold the slot across both sequential hybrid legs; never fan them out in parallel. Search upstream bodies are capped at 2 MiB per leg, indexed context at 256 KiB, and projected results at 128 KiB before bounded SDK text/structured duplication. Reject incomplete, failure-bearing or unrecognized diagnostic responses, including HTTP 200 timeout-warning objects with `timed_out: false`; never forward raw internal diagnostics or silently call a failed leg successful hybrid retrieval. A search leg with an actual generated meeting-date range may recognize only the exact safe-shaped pinned-backend implicit-MVA ANY/ALL capability advisory, disclose `mva_filter_warning` plus one generic caveat, and retain proven inclusive ANY semantics. Explicit ANY field wrappers fail and tested JSON quantifier modifiers are ignored by the pinned backend. Unknown/combined/malformed/timeout diagnostics still fail; context has no advisory exception. Tune concurrency only after keyword and semantic measurements on representative data.

Disconnect should cancel the active read as far as the SDK/backend allow, release the execution slot, and leave its rate admission counted. Do not advertise durable Tasks, stream replay or incremental result chunks. A normal bounded final result is sufficient for v1. If SSE is used for progress, test buffering/disconnect behavior through the actual ingress; SSE is not a throughput or durability mechanism.

Expose liveness separately from readiness. Readiness checks backend reachability and the configured published schema without creating tables, fetching documents or loading models on behalf of a public request. Keep checks from becoming uncontrolled expensive work.

Metrics: admitted/rejected queries by limiter, validation failures, active searches, query latency, mode, upstream failures and bounded session-state size. Avoid raw queries, session tokens, source text and IPs in default logs. Low-cardinality labels only; no session identifiers as metric labels.

Update Compose with an opt-in frontend service/profile, private backend connection, loopback frontend binding and readiness dependency. Preserve plain Manticore/ingestion workflows. Keep public hostnames, TLS and ingress configuration outside the public baseline repository. Anonymous search must never expose a corpus that requires private authorization.

## Implementation sequence

1. **Compatibility and contract spike:** exercise the pinned SDK and intended client against a minimal anonymous tool, Streamable HTTP and automatic MCP session handling. Pin the wire version, initialization/error contract and dependencies. No production corpus needed.
2. **Pure query/admission tests first:** typed inputs/results, keyword and semantic builders, allowed aliases, exact rolling limits, atomic joint admission, concurrency, expiry and startup hold. Use fake clocks and controlled upstreams.
3. **Read-only search service:** bounded Bun `fetch` client, query execution and result projection, cancellation/error mapping. Reuse schema knowledge, not ingestion write capabilities.
4. **MCP adapter:** discovery/tool schema, native MCP session establishment/validation, tool invocation and machine-readable errors. Integrate the tested common admission path.
5. **Compose and documentation:** minimal runtime image/dependencies, optional service, configuration defaults, startup/readiness and example client setup. Update the current authenticated-frontend language in the existing READMEs to match this anonymous design.
6. **Disposable end-to-end verification:** create a unique Compose project and fixture corpus; exercise actual MCP client requests, real Manticore queries and both limits. Do not mutate the default corpus or download original documents. Run existing ingestion regressions after integration.

## Acceptance checks

- Anonymous supported client discovers and invokes both tools without login; query identity persists across reconnects.
- Same-session unit admissions: exactly 200 available, further reservations rejected before backend execution. Mixed cost-one/cost-two calls cannot overshoot or partially debit. Independent sessions do not share that session counter.
- Aggregate unit admissions across multiple sessions: exactly 800 available, further reservations rejected. A saturated global counter blocks otherwise fresh sessions.
- Concurrent near-boundary requests never overshoot either limit. Rejections do not partially consume one counter; slot release works on success, timeout and cancellation.
- Rolling-boundary expiry and retry timing are deterministic. Limit reductions apply to existing history immediately; reusing a native session ID retains its budget; creating another session never resets the global history.
- Unknown/forged/expired session IDs, arbitrary limiter keys, session floods, bounded-state exhaustion and startup holds behave as documented.
- Session issuance and cheap protocol traffic cannot bypass global query admission or allocate unbounded resources.
- Quoted text, query operators, injected identifiers, huge requests and broad filters cannot become arbitrary queries or writes.
- Keyword/semantic/hybrid results match the fixture schema; semantic-model incompatibility and partial/unknown-warning legs fail explicitly rather than silently changing mode. Only the exact scoped MVA capability advisory described above is recognized and generically disclosed.
- Diverse search pages preserve bounded-window semantics and deterministic tie-breaking on a frozen index; context pages preserve document identity and follow sparse chunk indices to an honest final sentinel.
- Meeting dates are not approval dates; proposed, committee-recommended, council-authorized, executed and spent are different claims. Search does not establish an annual numeric maximum or selected-corpus completeness. Missing source types remain a separate feedback backlog; this iteration acquires no additional documents.
- Public responses and logs contain no internal paths, raw provenance, credentials or backend error dumps.
- SDK/client error interop, health/readiness, ingress disconnect behavior and private backend exposure are exercised on the selected deployment path.
- Multi-worker startup is prevented or explicitly unsupported; cluster-wide claims require a shared-store concurrency test, not a per-process test.

## Scope boundaries and decision gates

The service uses native MCP sessions for anonymous fairness, not authenticated identity. Codex connects through standard initialization using only the MCP URL. Public-corpus selection, TLS ingress and actual resource measurements are deployment gates; 200/800 are initial configurable policy values, not a benchmark result.

## Protocol references

- Native Streamable HTTP sessions: https://modelcontextprotocol.io/specification/2025-11-25/basic/transports

- Published transport bindings: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports
- Streamable HTTP: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
- Versioning and legacy compatibility: https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning

The deployed endpoint uses standard handshake-era MCP sessions. The modern references explain why that session mechanism is not a sessionless-protocol feature. SDK implementation and named client support must be checked against that published wire contract rather than inferred from a generic “supports MCP” label.
