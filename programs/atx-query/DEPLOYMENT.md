# Production deployment tasks — full civic scope

This is a working deployment backlog, not authorization to deploy. No public
deployment, provisioning, credential creation, upload or live index change is
performed by this document. Complete the agent-owned preparation work now;
execute external changes only in a separately authorized rollout. Storage, TLS,
serving, monitoring, backups, restore, cost and concurrency are deployment tasks,
**not blockers to getting gathered data READY for ingestion**.

Read with [ingestion](INGESTION.md), [originals](ORIGINALS.md),
[MCP operation](mcp/README.md), the [current brief](../../MCP-BRIEF.md) and
[baseline Compose](compose.yaml). These describe implementation, not evidence
that the full release corpus or production infrastructure has passed acceptance.

## Initial cloud placement decision

The operator selected one DigitalOcean Basic Regular `s-2vcpu-4gb` node:
4 GiB RAM, 2 shared vCPUs, 80 GiB disk, $24/month, reusing the existing Spaces
subscription. Single-node downtime is accepted; scale up only if measurements
justify it. Do not silently provision the previously recommended 8 GiB node.

[Operator TODO](TODO.md) contains only required operator decisions/access.
[Launch runbook](deployment/LAUNCH.md) links the candidate production Compose
profile and the homelab repository's existing Ansible/age custody conventions.
Profile normalization and Ansible syntax checks are not full-corpus capacity or
public-launch acceptance. Provisioning/public exposure still require explicit
rollout authorization; existing services and the no-push restriction remain intact.

## Settled scope and ownership

- Publication approval is **YES for anything gathered**, including Austin spending,
  contracts, purchase orders, votes and Travis County records. The required release
  is not restricted to Legistar. Missing adapters or validation become owned tasks,
  not reasons to redefine the release as a Council-only pilot.
- Preserve exact archived original bytes. Raw/unvalidated originals that are
  byte-valid remain user-approved publication candidates, with explicit labels;
  publication approval does not establish semantic validity or completeness.
- DigitalOcean Spaces is the selected storage provider: private, versioned, with
  distinct proper reader/writer IAM. Provider compatibility still requires proof.
- Anonymous MCP uses normal native initialization, not accounts, OAuth, API keys,
  separate bootstrap calls or custom session headers. Caddy supplies HTTPS.
- Collector repairs must be merged back into `feat/search`. Current inspected
  history includes repair merge `5f0bada` and repair commit `f1a3eb9`; verify the
  final integrated revision rather than repeating or assuming that merge.
- Preparation does not authorize bypassing a 403, bot challenge or other access
  restriction. Record blocked acquisition honestly and use authorized alternatives.

**Agent-owned** means implementation, inventory, validation, evidence and runbooks
are the agent's work; do not ask the operator to finish them. **Operator-owned
inputs** are actual placement/exposure authorization, controlled repository access,
provider account material and secrets supplied through approved custody, plus
operational budget/retention objectives. Joint tasks require agent execution and
operator authorization/acceptance, not credentials in a chat or public document.
No destination host, domain, bucket, identity or deployment repository is assumed.
Use placeholders such as `<deployment-repository>` and `<public-mcp-origin>` only.

All tasks below start **open/unverified** unless their acceptance evidence is
explicitly attached. A reported source count or prior pilot success is not closure.
Record task ID, final source revision, frozen corpus/manifest identity, evidence
location, result, limitations and owner when closing each task. Keep sensitive
receipts outside the public repository; publish only sanitized summaries.

Preparation checkpoint:

- **DEP-01 complete:** repair `f1a3eb9` merged into `feat/search` as `5f0bada`;
  all 23 merged files matched the reviewed repair, MCP/ingestion source was
  unchanged by the merge, and 26 integrated pagination/terminal tests passed.
- **DEP-02 complete for gathered holdings:** frozen inventory and publisher-v1
  manifest reconcile 11,336 unique bodies, 32,647,873,970 bytes and 12,447 source
  references. Full-byte readback passed. This does not close the 487 unacquired
  Council URLs or claim files for the 43 other metadata-only county events.
- **DEP-03 implemented and independently reviewed:** the real-source read-only
  smoke covers all 348,206 tabular rows and both gathered City minutes PDFs;
  the independent complete Python suite passed 270 tests with one opt-in skip.
  Complete-corpus preparation remains DEP-06, not an adapter-test claim.
- **DEP-04 partially complete:** preparation writes a hash-bound original-capture
  inventory and explicit derived-row-to-capture mapping. MCP result projection
  and the end-to-end search-to-original checks remain required deployment work.
- **DEP-06 READY for encoding/index ingestion:** two successful complete offline
  prepares produced the same input identity, corpus hash, counts, original-only
  disposition and capture-link artifact. The corpus has 1,141,186 chunks across
  366,067 searchable documents; all 348,206 tabular records link to frozen upstream
  captures. The one malformed PDF remains available as an exact original through
  an explicit, input-bound original-only disposition; 80 textless originals also
  remain retained. Unlisted extraction errors still fail closed. Full streaming
  corpus/mapping checks passed and output hashes were rechecked after the unchanged
  rerun. No encoding, live index replacement, upload or public deployment occurred.

The private preparation evidence is identified by inventory SHA-256
`8ae88e88c8b2a749a7f0fc3ebddaea89c8f7123318f85858bd15fbfe80c73bbe`
and original-manifest SHA-256
`05779e08963a40b09ebcbd1fbdc7263354148a7e4bf10bc64b90077a5611638c`.
Storage/provider, upload, ingress and operational tasks remain open.

## Known acquisition baseline (reported, not ingestion acceptance)

| Source | Known state | Required treatment |
| --- | --- | --- |
| Travis County Court | Background collection completed: 158 sessions, 522 files, 15.27 GB | Reconcile archive, dates, hashes and extraction; collection complete does not mean index complete. |
| Socrata | Four datasets, 348,206 rows | Identify each dataset, row keys, coverage, capture format and join semantics. Includes approved spending/contracts/PO scope; do not infer every required source is complete. |
| Council | Partial: 668 files collected, 487 pending | Preserve pending/blocked inventory and date gaps; do not label complete. |
| City approved minutes | August 14 accepted; August 29 raw/unvalidated | Preserve the archive's actual year/date identity; label August 29 unvalidated rather than promoting it to accepted. |

These are acquisition observations, not a deduplicated combined-file total, release
row count, complete date range or proof of successful extraction. Votes and other
required civic records need explicit inventory even when represented inside one
of these archives rather than a separately counted dataset.

## A. Integrated source and ingestion readiness

### DEP-01 — Freeze the integrated repair/release revision

**Owner:** Agent. **Depends on:** none. **Operator inputs:** none.

Confirm the reviewed collector repair is an ancestor of the final `feat/search`
release head; merge the reviewed repair back if absent under separate change
ownership. Re-run relevant collector regressions on the integrated tree, preserving
pagination, identity, retry and transport-boundary evidence.

**Acceptance:** record merge ancestry, exact final revision, regression results and
remaining dirty/uncommitted changes. A repair-branch-only test is insufficient.
This document neither stages nor commits nor performs that merge.

### DEP-02 — Reconcile the full gathered-source register

**Owner:** Agent. **Depends on:** DEP-01. **Operator inputs:** explicit archive
locations/access only if not already supplied; no infrastructure credentials.

Read archive databases read-only and inventory every gathered family: Council
agendas/attachments/minutes/votes, City minutes, spending, contracts, POs, the four
Socrata datasets, and Travis County Court. Identify source system/dataset IDs,
record keys, capture timestamps, actual date ranges, requested versus observed
coverage, source URLs, file types, sizes, hashes and duplicate references. Resolve
reported counts against the actual artifacts, preserving both receipts if changed.

**Acceptance:** frozen source register and machine-readable reconciliation with
per-source counts, date coverage/gaps, pending items, 403/challenge failures and
explicit unknowns. No invented date range, inferred vote, citywide completeness or
claim that an empty result means no record exists.

### DEP-03 — Make every source family ingestion-compatible

**Owner:** Agent. **Depends on:** DEP-02. **Operator inputs:** none beyond archives.

Exercise existing Legistar/CivicClerk/document readers against the gathered files.
Implement and test missing structured-source adapters for Socrata spending,
contracts, POs, votes and any County/City format not already supported. Do not
assume arbitrary JSON/CSV supplied to `--documents` gives meaningful row ingestion.
Define deterministic IDs, field types, titles, source URLs, kinds, dates and
versioned mapping rules; preserve amounts, currency, status and agency/jurisdiction
without conflating proposed, authorized, executed and spent. Keep meeting dates
separate from action/approval/payment dates and source capture times.

**Acceptance:** representative real-source adapter receipts plus regression fixtures
for each family, stable rerun identity, explicit row/record counts and typed
provenance. Joined votes/contract records retain source keys and join evidence;
ambiguous or missing joins are labeled, not guessed. Missing implementations stay
release tasks, not silent exclusions.

### DEP-04 — Capture row originals and link synthetic metadata honestly

**Owner:** Agent. **Depends on:** DEP-02, DEP-03. **Operator inputs:** none.

For structured rows, preserve the exact gathered export/response bytes as the
original capture, with capture timestamp, dataset/query identity, row keys and
hash. If a capture is missing, perform only authorized acquisition in its own task;
never manufacture an upstream original from a rendered row. Tie synthetic searchable
records to their capture and row locator through a tested provenance mapping.
Keep `metadata:` IDs explicitly synthetic: current original lookup returns
`no_original` for those IDs. Implement a separately reviewed capture-link mapping
where needed; do not pretend a metadata ID is a file hash or that the existing tool
already supplies row-to-capture retrieval.

**Acceptance:** a traced row-to-search-to-capture example per structured family,
with byte hash and row locator; missing captures and metadata-only records have
honest unavailable/no-original outcomes. Expose bounded source-family and date-field
semantics: a payment or purchase-order date must not be described as a Council
meeting date merely because the current index uses the legacy `meeting_dates`
filter projection. Test date filters against the source-specific date field and
preserve literal contract dates without inventing approval history. Synthetic
summaries, analyst reports, normalized exports and extracted text are not
mislabeled unchanged originals.

### DEP-05 — Validate, label and audit gathered bytes and extraction

**Owner:** Agent. **Depends on:** DEP-02 through DEP-04. **Operator inputs:** none;
publication approval is already given.

Validate byte lengths, recorded SHA-256, format identification, readability and
provenance; distinguish byte integrity from content/date/schema validation.
Keep accepted and raw/unvalidated labels, including the City minutes distinction.
Do not discard a byte-valid approved raw original simply because semantic
validation or text extraction is incomplete. Quarantine corrupt/missing bytes with
reasons; never fabricate replacements. Preserve originals unchanged, including
embedded metadata; derivatives and labels live separately.

Audit PDF/Office extraction, literal table whitespace, page/logical-unit citations,
truncated tails, unsupported formats and textless files. The current pipeline does
**no OCR**: image-only/empty PDFs can remain available as originals while producing
no search chunks. No extracted text is proof that a source record is absent.

**Acceptance:** per-source validation report and explicit exclusions/limitations;
raw-unvalidated, accepted, pending, corrupt and non-searchable statuses remain
distinguishable. Existing failures that abort preparation are repaired or explicitly
isolated with evidence, not silently bypassed or relabeled successful.

### DEP-06 — Produce the complete ingestion-ready package

**Owner:** Agent. **Depends on:** DEP-01 through DEP-05. **Operator inputs:** none
from Spaces, DNS, TLS or production IAM.

Freeze the complete selected source set, all source flags/mappings, validation
labels, row-capture links, original manifest, expected document/metadata counts,
per-family/date coverage and exclusion ledger. Run preparation in a separate
runtime directory outside the source trees; verify separation before writes.
Use pinned tokenizer/model identities and the current layout-preserving policy;
verify extraction-cache identities/checksums rather than relabeling stale caches.
Preserve old runtime/corpus evidence.

**Acceptance — READY for ingestion:** successful complete-set `prepare` receipt,
manifest/corpus/audit identities, deterministic rerun checks, full source-family
reconciliation, original inventory including textless/unvalidated-but-byte-valid
files, and an explicit gap report. Any unavailable required records remain named
acquisition tasks with accurate coverage; READY is not a completeness assertion.
No upload, production alias switch or public deployment is necessary for this gate.

## B. Deployment repository, storage and independent publication

### DEP-07 — Inventory and reuse the existing deployment conventions

**Owner:** Agent. **Depends on:** none; may run alongside A. **Operator inputs:**
authorized deployment repository access and confirmation of actual destination
placement when not discoverable from supplied configuration.

Inventory `<deployment-repository>` before adding stacks: read its AGENTS/README,
task runner, app stack, ingress, updater, encrypted-secret and backup conventions.
Discover existing service/volume ownership and ports through authorized read-only
inspection. Reuse the ordinary app stack and shared updater where applicable;
do not introduce a parallel orchestrator, per-app updater, deployment identity or
SSH key. Keep this portable baseline free of destination settings.

**Acceptance:** scoped integration design references actual neighboring conventions,
proposed placement and capacity, existing conflicts and operator-owned missing
inputs. No guessed host/domain or newly created deployment stack by default.

### DEP-08 — Provision private versioned Spaces and prove IAM/compatibility

**Owner:** Agent execution + operator account/custody authorization.
**Depends on:** DEP-07. **Operator inputs:** approved account, region/bucket
allocation, separate reader/writer credentials through secret custody, and explicit
permission for disposable provider tests. These are rollout inputs, not prep blockers.

Provision private storage with versioning Enabled, TLS, no public ACL and scoped
prefix access. Separate an administrative versioning/retention identity from the
publisher and MCP reader. Reader must support exact-version GET and deny writes,
deletes and multipart administration. Publisher needs versioning inspection,
GET/version GET, conditional PUT/multipart completion and abort for its prefix,
not version deletion/public ACL administration. Adapt to actual Spaces-supported
IAM; do not treat AWS-shaped example policy or local root credentials as proof.

**Acceptance:** sanitized read-back of bucket privacy/versioning and real principal
permission tests in an authorized disposable prefix. Prove returned version IDs,
conditional single/multipart writes, pinned-version GET, SigV4 and safe response
header overrides against Spaces. A later bad fixture version cannot change a newly
issued lookup for the accepted version; fresh-catalog adoption of wrong latest
bytes must fail. Unsupported required operations remain a release failure, not
permission to silently weaken integrity. Record secret names/custody/rotation only,
never values; no production writer key reaches MCP.

### DEP-09 — Upload unchanged originals and publish the catalog

**Owner:** Agent. **Depends on:** DEP-06, DEP-08. **Operator inputs:** authorized
upload window and provisioned writer secret via approved custody.

Run the real publisher on the complete original manifest, independent of text-index
coverage. Validate local hashes, then stream-GET/hash each stored exact version,
checking actual/declared length and rejecting Content-Encoding. ETag and uploaded
checksum metadata are not independent proof. Commit only verified object/version
and allowed corpus membership into schema-v1 SQLite. Keep one canonical catalog
writer and bounded multipart buffers; resume without silently overwriting mismatches.

**Acceptance:** per-source reconciliation of original memberships, unique hashes,
bytes and version receipts, including textless and labeled raw originals. A repeated
publication adds no versions/memberships; injected upload/readback failure publishes
no affected membership. Record any partial successful progress honestly. Retain
local originals and orphan/multipart recovery procedures. This task is not index
publication or MCP enablement.

## C. New complete ingest and serving integration

### DEP-10 — Encode and build the new complete immutable snapshot

**Owner:** Agent. **Depends on:** DEP-06; storage upload is independent.
**Operator inputs:** authorized index-build destination/window and capacity.

Run a **new complete ingest** with every intended archive/source adapter from the
frozen package, not just the newly gathered subset. Verify pinned tokenizer,
384-D normalized vectors, cache/partial-prefix checksums and query/document model
compatibility. Bound inference/extraction concurrency; budget transient build RAM,
CPU/disk separately from serving defaults and retained rollback tables. Enforce one
ingestion writer per alias across workdirs/hosts, not just the local workdir lock.

**Acceptance:** successful prepare/encode/index evidence for the exact full source
set, per-source/document/chunk counts, extraction exclusions, keyword/native semantic
checks and model compatibility. Preserve the prior alias on any failure. Never
replace the stable alias with only the new Council/County/Socrata subset. Where the
existing index command switches after its own gates, first validate on a separate
candidate alias so release-wide checks precede the production switch.

### DEP-11 — Validate and promote the complete index with rollback

**Owner:** Agent execution + operator promotion authorization.
**Depends on:** DEP-10. **Operator inputs:** promotion window.

Read back physical schema, snapshot identity and exact counts against the frozen
manifest. Sample every family, dates, provenance, row-capture mapping and table
layout. Test multi-date point and between-date gap controls, honest zero hits,
keyword/semantic/hybrid/context behavior and recognized MVA advisory boundaries.
Record full coverage and gaps independently of bounded search windows. Promote the
stable alias only after all release-wide gates pass, retaining prior physical
snapshot and rollback instructions.

**Acceptance:** alias read-back names the verified complete snapshot; full-set rerun
reuses it. Restore serving CPU/RAM/swap/thread settings and read them back, checking
health, persistent volume state and semantic behavior. Prove rollback against a
safe target before release; no unbounded snapshot-retention capacity claim.

### DEP-12 — Wire the existing MCP and catalog into the deployment

**Owner:** Agent. **Depends on:** DEP-07, DEP-09, DEP-11.
**Operator inputs:** provisioned reader secret through approved custody.

Extend the existing service, not a replacement architecture. Configure explicit
public labels/aliases and actual kinds for all approved families; default kind
allowlists do not prove ingestion or include new kinds automatically. Enable
`get_original_document` explicitly with the private Spaces endpoint/region/bucket,
reader-only credentials and read-only catalog-directory mount. Retain DELETE
journal, read-only/no-create reader and fail-fast locking; do not enable WAL or
replace a single-file mount inode. Keep publisher credentials and administrative
manifests out of the image and reader runtime. Baseline Compose does not already
wire this entire production configuration.

**Acceptance:** validate the real combined manifest and read back effective mounts,
secret names, image revision, aliases/kinds and nonsecret settings. Search/context
stay available; original lookup enforces corpus membership, version pinning and
honest metadata/no-original outcomes. Writer lock/crash recovery fails sanitized
and recovers correctly without blocking the event loop on a busy timeout.

### DEP-13 — Integrate Caddy TLS and private backend boundaries

**Owner:** Agent execution + operator ingress authorization.
**Depends on:** DEP-07, DEP-12. **Operator inputs:** actual approved public origin,
DNS/routing control and certificate custody; no assumed domain or host.

Configure production ingress in the deployment repository, preserving Caddy and
public Host/Origin validation (including local healthcheck hosts). Expose only the
intended `/mcp` public route; keep Manticore HTTP/SQL/MySQL, readiness/metrics,
SQLite and ingestion private. Validate the pinned Caddy configuration and combined
Compose/stack configuration as appropriate before applying. Bound connections,
headers, bodies and read timeouts; preserve native client POST/DELETE behavior.

**Acceptance:** actual external HTTPS chain/renewal and HTTP policy checks, URL-only
anonymous initialize/discovery/invocation through Caddy, origin/host negative
controls, private-backend non-exposure, disconnect/deadline tests and internal
health checks. Parser success or loopback HTTP alone is not TLS deployment proof.
Also execute the [post-quantum verification gate](deployment/LAUNCH.md#tls--post-quantum-verification-gate--not-yet-verified)
for every release HTTPS endpoint, including Spaces and original-download hosts.
Record certificate-chain authentication algorithms independently from negotiated
hybrid key exchange. The operator explicitly approved RSA-4096 controlled leaves
and X25519+ML-KEM where supported, with provider-controlled certificate/chain
exceptions audited and reported before public exposure. This supersedes the
blanket all-certificates-PQ/no-256-bit-ECC blocker for that approved policy; do not
mislabel classical authentication as PQ or claim untested negotiation passed.

## D. Capacity, egress, observability and recovery

### DEP-14 — Enforce admission, concurrency and deployment lifecycle limits

**Owner:** Agent. **Depends on:** DEP-12, DEP-13. **Operator inputs:** approved load
window and any deliberate policy tuning, not a request to reselect defaults.

Retain default rolling query caps **200/session, 800/global**; keyword, semantic
and context cost one, hybrid atomically costs two and runs sequentially. Retain
independent original-link caps **20/session, 80/global**. Failed admitted work
remains charged. Prove standard 2025-11-25 native initialization, session expiry,
DELETE, restart/reinitialization and the production 60-second startup hold.
Enforce exactly one frontend worker/process/replica/admission authority and
stop-first deployment without overlapping old/new instances. Shared atomic durable
accounting is a prerequisite for any later scale-out, not independent counters.

**Acceptance:** boundary and concurrent near-cap tests, no partial hybrid debits,
no new-session global reset, busy/deadline/output bounds and retained accounting
on cancellation. One locally awaited backend slot is not proof native CPU work
stopped after disconnect: measure/drain residual work or enforce backend limits,
and document remaining overlap. Measure representative full-corpus resource/latency
behavior and load shedding; rate caps are not guaranteed throughput.

### DEP-15 — Enforce transfer/egress budgets separately from link issuance

**Owner:** Agent implementation + operator budget/operational approval.
**Depends on:** DEP-08, DEP-12. **Operator inputs:** cost ceiling, alert recipients
and required hard transfer-byte/concurrency limits.

Implement a measured download/egress control path appropriate to required hard
limits, using a controlled proxy if provider facilities cannot enforce them.
Preserve allowlisted membership, exact pinned-version bytes, safe attachment MIME
and filenames; test largest files and Range/retry/replay behavior. Inventory Spaces
storage, retained versions, multipart leftovers, readback traffic, transfer charges,
backup copies, compute and build/rollback headroom in the cost model.

**Acceptance:** measured transfer concurrency/bytes and budget alerts against
approved limits, including replay and parallel downloads. **URL issuance limits
and TLS do not enforce egress or download-byte budgets**: presigned bearer URLs
are replayable until expiry (default 900 seconds), and session deletion does not
revoke them. Do not claim a hard cap from 20/80 links or lower TTL. If hard controls
are not yet implemented, keep this release criterion open with quantified risk,
not a false claim of protection.

### DEP-16 — Add monitoring, alerting and incident procedures

**Owner:** Agent. **Depends on:** DEP-12 through DEP-15.
**Operator inputs:** existing monitoring integration and alert delivery ownership.

Reuse existing monitoring; instrument private low-cardinality health/readiness,
admissions/rejections, active searches/links, modes, latency/timeouts/upstream
failures, session capacity, CPU/RAM/disk, catalog locks, coverage freshness,
publication failures, TLS expiry, Spaces egress and cost. Existing internal
`app.stats()`/shutdown aggregates are not already a production scraper endpoint.
Do not log raw queries, text, private paths, session IDs, credentials or signed URL
query strings; sanitize provider/proxy logs as well as application logs.

**Acceptance:** induced safe fixture failures generate delivered alerts and recover;
validate retention/redaction with sampled logs. Runbook distinguishes protocol,
backend, extraction, storage/IAM, hot-journal, quota and upstream acquisition
failures; readiness success does not claim warm/relevant native embeddings.

### DEP-17 — Back up and restore the full release state

**Owner:** Agent execution + operator retention/recovery objectives.
**Depends on:** DEP-09, DEP-11, DEP-12. **Operator inputs:** approved independent
backup destination, retention, recovery-time/recovery-point objectives and custody.

Create consistent backups of original bytes/versions, catalog plus membership,
source captures/databases, frozen manifests/provenance/validation ledgers, compatible
index snapshots/model caches and deployment configuration. Keep secret recovery
separate under existing encrypted custody. Define safe snapshot retirement and
abandoned multipart cleanup without granting runtime delete privileges. Versioning
is neither independent backup nor WORM immutability.

**Acceptance:** restore into an authorized isolated environment, validate schema,
counts/hashes, pinned-version GET, full-source search/context/original retrieval and
model compatibility; record measured recovery times and data loss against objectives.
Prove index rebuild from preserved complete inputs and rollback without modifying
production. A backup job success or container restart alone does not close restore.

## E. Final release evidence and actual client acceptance

### DEP-18 — Source/schema/metadata/docs sanitization of the integrated release

**Owner:** Agent. **Depends on:** DEP-01 and all integrated implementation changes.
**Operator inputs:** authorization for any destructive history remediation only.

Run source checks and inspect actual emitted schema/provenance, original embedded
metadata, runtime images/build contexts, documentation, final integrated tree and
reachable release history for secrets, private identities/paths, internal URLs,
unsupported completeness claims and leaked operational material. Include the
sanitized collector-repair merge **and current `feat/search` history**; a clean
repair diff does not establish that all inherited history is clean. Keep public
examples portable and placeholder-only.

**Acceptance:** sanitized findings report covering final revision/tree/history and
representative public outputs, with owned remediation/retest evidence and no claim
that all history is clean without a complete scan. Source/schema/metadata findings
are deployment tasks, not automatic rewriting instructions: do not alter archived
original bytes or silently rewrite Git history. Resolve genuine publication risks
through explicit reviewed handling while retaining identity and approval labels;
never promise metadata was scrubbed from an unchanged original.

### DEP-19 — Run actual Codex and Terra acceptance on the frozen release

**Owner:** Agent executes tests; independent Terra reader judges acceptance.
**Depends on:** DEP-09, DEP-11 through DEP-18. **Operator inputs:** authorized target
and acceptance window; public exposure only after its separate authorization.

Freeze the deployed image/source revision, catalog and complete corpus identities.
Run actual Codex using only `<public-mcp-origin>/mcp`, standard native initialize
and no custom credentials/bootstrap. Require real completed tool events and
matching backend admissions, not merely a zero CLI exit. Have Terra independently
exercise full civic scope: Council minutes/votes, spending/contracts/POs, structured
row provenance/capture links, raw-unvalidated labels and Travis County; test
keyword/semantic/hybrid/context plus search-to-original actual downloads. Prevent
shell/filesystem fallback from substituting for the interface under acceptance.

**Acceptance:** fresh per-round attempts/results/judgments, failures retained,
reproducible queries, explicit date/gap/no-OCR limitations and actual byte-hash/length
checks of downloaded PDF/Office/structured captures including a large original.
A returned URL is not a download. Prior Council-only Terra, SDK fixtures, RustFS
or ad-hoc backend results do not establish acceptance of this integrated Spaces,
TLS and full-source release. Repair regressions and repeat independent acceptance
against the new frozen revision before claiming success.

### DEP-20 — Authorize rollout, verify exact state and hand off operations

**Owner:** Joint. **Depends on:** DEP-01 through DEP-19.
**Operator inputs:** explicit production exposure/cutover authorization and named
operational ownership through private deployment records.

Complete remaining authorized deployment tasks in the existing deployment
repository, not this public baseline. Record tested immutable image identities,
source/corpus/catalog revision, secret references, DNS/TLS settings, one-worker
stop-first procedure, startup hold, monitoring, cost controls, backup/restore and
rollback. Read back the exact live target after every external state-changing step;
local parser checks are not evidence that intended state is running.

**Acceptance:** final private release checklist links each closed task's evidence,
records any still-open criterion as a release failure rather than marking done,
verifies public URL-only client behavior and internal boundaries after cutover,
and assigns on-call/rotation/restore responsibilities. No public deployment is
claimed or authorized by completion of this backlog document.
