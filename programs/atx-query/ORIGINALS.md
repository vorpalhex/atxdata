# Verified archived originals (optional)

This extends the existing anonymous Bun MCP. It does not replace the search
service, extracted-text index, source archive, or existing Compose project.
No deployment or DigitalOcean provisioning is part of this feature.

## Public interface

The tool is advertised only with `MCP_ORIGINALS_ENABLED=1` and complete explicit
configuration. Otherwise the existing two-tool MCP and its tests are unchanged.

`get_original_document({document_id: "sha256:<64 lowercase hex>", corpus?: "label"})`
returns only `document_id`, `sha256`, `byte_length`, `media_type`, `filename`,
`download_url`, and UTC `expires_at`. It returns generic metadata, not inline
binary, base64, a reconstructed file, or an MCP embedded resource. The client
must actually GET the URL to receive the original bytes. Downloaded content is
untrusted. No source URL is fetched, and no URL, key, or path input is accepted.

A configured corpus label is required (omitted uses the first existing
`MCP_PUBLIC_ALIASES` label). Membership is checked in `corpus_originals`, not in
the text index. A known hash in a different corpus is not authorization.
`metadata:` IDs return `no_original`; absent membership returns
`original_not_found`; invalid IDs/corpora return `invalid_input`.
Catalog/schema/provider problems return `original_unavailable`, without local
SQLite paths, bucket names, credentials or provider diagnostics.

The independently shared original-link admission budget defaults to 20 per
session / 80 globally in a rolling minute. Startup hold, cancellation, session
expiry/DELETE and shutdown apply. Failed admitted attempts consume the original
budget. Session replacement does not reset the global budget. Original issuance
never consumes Manticore's unchanged 200/800 backend-unit allowance. URLs are
bearer capabilities: issuance limits do NOT bound downloaded bytes, prevent
replay before expiry, or revoke already issued URLs at session deletion.

When originals are enabled, internal `app.stats()` and the existing shutdown log
also contain `originals: {admitted, rejected, active, sessions}` admission
aggregates. These are counters only, with no URLs, object keys, hashes, paths,
credentials or session IDs. No public statistics endpoint is added. With the
feature disabled, the existing statistics shape is unchanged.

## Synthetic-row capture projection

`get_original_document(metadata:...)` deliberately still returns `no_original`:
metadata hashes are not hashes of files. With originals enabled, bounded search
results and context chunks can include optional `capture_originals` (at most four
locators, sorted by `source_key`). Each locator contains only
`original_document_id`, `source_key`, `source_row_id`, `asset`, and `snapshot`.
Download the SHA256 capture ID using `get_original_document` with the **same
corpus**, then find the exact Socrata `:id` equal to `source_row_id` in the
unchanged capture. This does not create/export a per-row original or claim the
capture is a PDF. Missing mappings are not evidence no upstream capture exists.

The existing v1 originals catalog supports an optional additive table:
`capture_projections(corpus TEXT NOT NULL, derived_document_id TEXT NOT NULL,
source_key TEXT NOT NULL, original_document_id TEXT NOT NULL, source_row_id TEXT
NOT NULL, asset TEXT NOT NULL, snapshot TEXT NOT NULL,
PRIMARY KEY(corpus,derived_document_id,source_key))`. Existing originals and
membership schema/version remain unchanged; no ingestion/index schema changes.
An old catalog without this table retains existing responses. Mapping lookup
uses a fresh read-only handle, zero busy timeout, the indexed corpus+document
prefix, and LIMIT 5 to reject rather than truncate more than four locators.
Only the returned page is enriched (25 search results / 10 context chunks),
within the existing 128 KiB output cap and admission/session lifecycle. No new
tool, network fetch, or original-link issuance is performed by projection.
Every mapped capture must pass the existing verified-original validation and
`corpus_originals` membership check in the selected public corpus. Malformed
schema/IDs/locators, missing capture membership, wrong buckets and locks fail
closed as sanitized `original_unavailable`; no partial mapping is returned.

After publishing the unchanged captures, an operator can import the frozen
`derived-originals.jsonl` using the existing reader configuration (including
`MCP_ORIGINALS_ENABLED=1` and public aliases):

```sh
bun programs/atx-query/mcp/scripts/import-capture-projections.ts archive /operator/runtime/derived-originals.jsonl
```

This is an explicit **offline writer**: stop the originals publisher first and
use a writable catalog copy/mount, never the runtime read-only mount. The writable
open is explicitly noncreating: a missing catalog is rejected and remains absent.
Before creating the optional projection table or replacing mappings, the importer
validates the existing v1 originals schema, DELETE journal, and any projection
table's exact ordered column/primary-key signature on the locked writer connection.
Views and incompatible schemas are rejected even for empty input, leaving prior
mappings unchanged. It replaces only the requested corpus's mappings in one
transaction, validates IDs and exact Socrata locator composition, requires already
verified/published capture membership, and rolls back on duplicate/invalid/oversized
records or excessive locators. Reimporting identical input is idempotent; an empty
input on a valid catalog explicitly clears only that corpus's mappings (creating
the optional projection table if absent). Reads are sequential 8 KiB buffers with 16 KiB
per-line bounds and at most 10,000 unique captures per import. It does not read,
hash, rewrite or upload original bytes, grant new original memberships, or change
SHA verification. Prepared mappings are trusted operator provenance, not derived
from IDs supplied by a public client. The command prints only a count or a generic
error, never source paths, credentials, signed URLs or provider diagnostics.
Publication/import and provider acceptance remain operator/parent rollout gates;
this feature does not imply that real mappings were imported or deployed.

## Publisher and manifest

The Python publisher uses stdlib sqlite3 and exact-pinned boto3. This repository
has no root Python workspace; `programs/atx-query/uv.lock` is the standalone lock.
Normal install: `uv sync --project programs/atx-query --locked`. The publisher can
also run in a small dedicated Python environment without the ingestion/ML stack:

```sh
# From repository root. No credentials have defaults.
export ATX_ORIGINALS_WRITE_ACCESS_KEY_ID='YOUR_DISTINCT_UPLOAD_KEY'
export ATX_ORIGINALS_WRITE_SECRET_ACCESS_KEY='YOUR_DISTINCT_UPLOAD_SECRET'
PYTHONPATH=programs/atx-query/src uv run --no-project --with boto3==1.44.10 \
  python -m atx_query.originals \
  --manifest /operator/explicit-manifest.json --catalog /operator/originals.sqlite \
  --corpus archive --endpoint https://YOUR_S3_ENDPOINT --region YOUR_REGION \
  --bucket YOUR_PRIVATE_BUCKET
```

Use the installed `atx-query-originals` entry point equivalently. Repeat
`--corpus` for each configured public label. Add `--path-style` only if the
provider requires it. HTTP is rejected except loopback with explicit
`--allow-insecure-test`; there is no implicit AWS credential chain/IMDS lookup.
Administrative source paths exist only in this CLI manifest, never in MCP input
or catalog output. No automatic directory scan, remote fetch, extraction, OCR,
metadata rewriting or file-format conversion occurs.

Manifest schema (paths are illustrative, not committed archive samples):

```json
{"version":1,"records":[{"corpus":"archive","document_id":"sha256:<64lowerhex>","path":"/operator/archived/source.pdf","sha256":"<same64lowerhex>","media_type":"application/pdf","filename":"source.pdf"}]}
```

Every record must explicitly supply matching lowercase SHA256/document ID,
configured lowercase corpus identifier, and local file path. Metadata-only IDs
cannot be published. Filename is optional (defaults to basename); supply an
explicit safe ASCII name if the source basename is unsafe. Names are 1..128 ASCII
characters, start alphanumeric, contain only alphanumerics/dot/underscore/space/
hyphen, and cannot end in dot/space. MIME is optional, default octet-stream;
unvetted values become octet-stream. Vetted types are defined identically in
`original_manifest.py` and `mcp/src/original.ts` and tested across the languages.
Filename and Content-Disposition do not change the object body or original
format. Exact duplicates use one object, and may have multiple corpus memberships;
the first published filename/MIME remain canonical for that object.

The catalog is independent of searchable metadata. The supplied inventory's
10,086 originals, including 79 unsearchable files, can all be published/addressed;
there is no dependency on the 5,620 metadata records. This is capability, not a
claim that any archive-wide upload has happened.

## Integrity, concurrency and recovery

Objects use `originals/sha256/<first2>/<64lowerhex>`. The publisher:

1. Holds a nonblocking OS publisher lock for the canonical catalog path. All
   publishers must use that same catalog/lock; do not alias it via hard links or
   delete/replace the lock inode. One publisher per catalog; no directory scan.
2. Requires bucket versioning already Enabled. It streams the local source SHA256
   and byte count, rejecting mismatches before uploading.
3. HEADs existing objects and fully GET-verifies the returned exact VersionId
   before reuse. A mismatched existing object aborts; it is NEVER overwritten.
4. Creates absent objects conditionally (`If-None-Match: *`), also on multipart
   completion. Files >=8 MiB use sequential 8 MiB parts, not whole-file RAM.
   GET hashing uses 1 MiB blocks. Part buffers are bounded; very large objects
   remain subject to the provider's multipart/part-count limits.
5. Requires a nonempty, non-`null` returned VersionId, then GETs that version in
   full. Digest, actual byte count, and response ContentLength must match the
   expected local source. ETag/metadata alone never count as verification.
   Mutations between preflight and upload are detected by this readback.
   On that exact-version GET, ContentEncoding must be absent, null or empty;
   every other value is rejected before publication, including on existing-object
   reuse. The response body is closed on every verification/rejection path.
   Neither decompression nor a header rewrite is used to make an incompatible
   object appear valid: auto-decoding clients must receive the original bytes.
6. Only then performs one short SQLite transaction to insert the object and
   corpus membership. No S3 operation runs inside a SQLite write transaction.

Schema v1 is `PRAGMA user_version=1`: `originals(sha256 PRIMARY KEY, object_key,
bucket, version_id, byte_length, media_type, filename, verified_at)` and
`corpus_originals(corpus, sha256, PRIMARY KEY(corpus,sha256), FOREIGN KEY sha256
REFERENCES originals(sha256))`. See `original_catalog.py` for exact column types.
The Bun reader verifies schema, derived key, hash, configured bucket, safe size,
version, MIME and filename before official AWS SDK presigning. It uses explicit
static credentials and exact version GET only; it never uploads.

SQLite uses DELETE journal, not WAL. Each lookup opens a fresh read-only/no-create
handle, makes a bounded lookup, and closes it in `finally`. Committed in-place
publisher updates become visible to subsequent requests. Mount the catalog
DIRECTORY read-only in the MCP container, and set the path inside that mount;
do not copy/replace the inode underneath a single-file bind mount. Never enable
WAL for this catalog. A crash leaving a hot rollback journal can make read-only
lookups fail closed until the operator opens/retries the writer for recovery.
Do not use `immutable=1` for an actively published catalog.

Lookups use `busy_timeout=0`: an actual SQLite writer lock fails fast as sanitized
`original_unavailable`, consumes the already admitted original attempt, closes
the read handle, and can be retried after the publisher commits. There is no
one-second synchronous busy wait on Bun's event loop. SQLite file I/O itself
remains synchronous and is not preemptible by an AbortSignal; a configured short
presign deadline is not a hard bound on operating-system file I/O latency.

Retries/resume reuse exact existing verified objects without additional versions.
An upload or readback failure cannot create a new servable membership. Successful
earlier records remain committed when a later record fails; the CLI is not an
all-manifest atomic transaction. A failed upload may leave an unreferenced object
or multipart upload (e.g. process killed before abort); retry verifies before
publication. Use a provider lifecycle rule for abandoned multipart uploads. Do
not grant runtime delete rights to clean these up.

## Reader configuration

Required with feature enabled:

```
MCP_ORIGINALS_ENABLED=1
MCP_ORIGINALS_CATALOG=/catalog/originals.sqlite
MCP_ORIGINALS_ENDPOINT=https://YOUR_S3_ENDPOINT
MCP_ORIGINALS_REGION=YOUR_REGION
MCP_ORIGINALS_BUCKET=YOUR_PRIVATE_BUCKET
MCP_ORIGINALS_ACCESS_KEY_ID=YOUR_DISTINCT_READ_ONLY_KEY
MCP_ORIGINALS_SECRET_ACCESS_KEY=YOUR_DISTINCT_READ_ONLY_SECRET
```

Optional: `MCP_ORIGINALS_TTL_SECONDS` default 900, range 1..3600;
`MCP_ORIGINALS_SESSION_LIMIT` default20; `MCP_ORIGINALS_GLOBAL_LIMIT` default80;
`MCP_ORIGINALS_PATH_STYLE=1`; `MCP_ORIGINALS_ALLOW_INSECURE_TEST=1` only for explicit
loopback HTTP tests. Existing public corpus and startup/session config still apply.
No implicit credential resolution, IMDS, or network lookup is needed to sign.
Do not log returned bearer URLs. Bucket version retention/deletion is an operator
responsibility; a deleted pinned version makes an existing URL fail, not redirect
to different bytes.

## Credentials / provider release gate

Provision DISTINCT principals. A production runtime key must be read-only; the
publisher key must not be available to MCP. Code cannot prove an externally
supplied key's IAM policy by signing, and must not probe write permission by
writing. Verify denied PutObject/DeleteObject with the actual provider in an
explicitly authorized disposable prefix before deployment. Local fixture root
keys below are NOT evidence of production read-only IAM.

AWS-shaped reader policy (adapt to provider-supported policy syntax):

```json
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:GetObjectVersion"],"Resource":"arn:aws:s3:::YOUR_PRIVATE_BUCKET/originals/sha256/*"},{"Effect":"Deny","Action":["s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion","s3:AbortMultipartUpload"],"Resource":"arn:aws:s3:::YOUR_PRIVATE_BUCKET/*"}]}
```

Publisher needs GetBucketVersioning on the bucket and GetObject/GetObjectVersion,
PutObject (including multipart create/upload/complete), AbortMultipartUpload on
that prefix. It does not need version-delete, bucket-delete, or public ACL rights.
Enable versioning separately with an administrative principal. Keep bucket private,
TLS mandatory, provider access/audit logging and retention configured externally.
DigitalOcean Spaces is not proven by RustFS: version IDs, conditional multipart
completion, signed response overrides and IAM must be independently validated
against the authorized target before a production release. No such provisioning
or live deployment is authorized here.

## Repeatable disposable local S3 recipe

Prerequisites: Docker, Bun 1.3.14, Python >=3.11, uv; run from repository root.
This is a separate named Compose project with a project-scoped disposable volume,
loopback-only random port, no published console, fixture-only credentials and the
pinned multiarch RustFS digest. Do not point it at an existing Compose project or
production volume. Choose a fresh project name and an explicit local workdir.

```sh
export ORIGINALS_TEST_PROJECT=atx-originals-localtest-$(python3 -c 'import uuid; print(uuid.uuid4().hex[:12])')
export ORIGINALS_TEST_WORK="$HOME/.hermes/cache/scratch/$ORIGINALS_TEST_PROJECT"
mkdir -p "$ORIGINALS_TEST_WORK"
docker compose -f programs/atx-query/originals-local/compose.yaml up -d
# Read port (do not assume readiness from startup or a blind sleep).
docker compose -f programs/atx-query/originals-local/compose.yaml port s3 9000
# Set from the actual reported loopback port:
export ORIGINALS_TEST_ENDPOINT=http://127.0.0.1:REPORTED_PORT
# GET readiness; retry manually if not yet ready, never use a live backend URL.
curl --fail "$ORIGINALS_TEST_ENDPOINT/health/ready"
PYTHONPATH=programs/atx-query/src uv run --no-project --with boto3==1.44.10 \
  python programs/atx-query/originals-local/prepare.py \
  --endpoint "$ORIGINALS_TEST_ENDPOINT" --work "$ORIGINALS_TEST_WORK"
# Fixture credentials ONLY. The RustFS root fixture deliberately has admin rights.
export ATX_ORIGINALS_WRITE_ACCESS_KEY_ID=atx-fixture-only
export ATX_ORIGINALS_WRITE_SECRET_ACCESS_KEY=atx-fixture-secret-not-for-production
PYTHONPATH=programs/atx-query/src uv run --no-project --with boto3==1.44.10 \
  python -m atx_query.originals --manifest "$ORIGINALS_TEST_WORK/manifest.json" \
  --catalog "$ORIGINALS_TEST_WORK/catalog.sqlite" --corpus fixture \
  --endpoint "$ORIGINALS_TEST_ENDPOINT" --region us-east-1 \
  --bucket originals-fixture --path-style --allow-insecure-test
# Repeat the publisher command: no extra object versions or catalog rows.
(cd programs/atx-query/mcp && bun install --frozen-lockfile)
```

Start a SEPARATE loopback-only MCP, in another terminal with the same fixture env:

```sh
MCP_PUBLIC_ALIASES=fixture=fixture_documents MCP_HOST=127.0.0.1 MCP_PORT=0 \
MANTICORE_URL=http://127.0.0.1:9 MCP_STARTUP_HOLD_MS=0 MCP_TEST_ALLOW_SHORT_HOLD=1 \
MCP_ORIGINALS_ENABLED=1 MCP_ORIGINALS_CATALOG="$ORIGINALS_TEST_WORK/catalog.sqlite" \
MCP_ORIGINALS_ENDPOINT="$ORIGINALS_TEST_ENDPOINT" MCP_ORIGINALS_REGION=us-east-1 \
MCP_ORIGINALS_BUCKET=originals-fixture MCP_ORIGINALS_PATH_STYLE=1 \
MCP_ORIGINALS_ALLOW_INSECURE_TEST=1 MCP_ORIGINALS_ACCESS_KEY_ID=atx-fixture-only \
MCP_ORIGINALS_SECRET_ACCESS_KEY=atx-fixture-secret-not-for-production \
bun programs/atx-query/mcp/src/main.ts
```

The intentionally unavailable Manticore address avoids touching any live index.
Only the original tool is exercised; `/readyz` still checks the existing search
backend and is not expected to pass in this isolated recipe. Use `/healthz` or
native initialization for readiness, not a backend/index request. Read the actual
MCP port from its `listening` JSON, then in the original terminal:

```sh
bun programs/atx-query/mcp/scripts/verify-originals.ts \
  --manifest "$ORIGINALS_TEST_WORK/manifest.json" \
  --mcp-url http://127.0.0.1:REPORTED_MCP_PORT/mcp \
  --s3-origin "$ORIGINALS_TEST_ENDPOINT"
```

The verifier uses the official MCP SDK, actually downloads each returned URL,
streams local and downloaded SHA256/byte counts, and checks version pin,
attachment/MIME and absent ContentEncoding. It prints receipts, never binary or
bearer URLs. Generated 17 MiB binary exercises multipart; duplicate fixture records
exercise shared storage. Real archived PDF/DOC/DOCX/XLSX/PPTX pilot acceptance is
a separate parent-owned test, not fabricated fixture output.

To test persistence, `docker compose ... stop`, then `up -d`, read the new port,
repeat preparation/publication and restart the isolated MCP with the new endpoint.
When finished, stop only the isolated MCP with Ctrl-C, then explicitly destroy
ONLY this disposable project and its volume:

```sh
docker compose -f programs/atx-query/originals-local/compose.yaml down -v
unset ATX_ORIGINALS_WRITE_ACCESS_KEY_ID ATX_ORIGINALS_WRITE_SECRET_ACCESS_KEY
```

## Offline tests and quality evidence

```sh
(cd programs/atx-query/mcp && bun test && bun run typecheck)
PYTHONPATH=programs/atx-query/src uv run --no-project --with pytest --with boto3==1.44.10 \
  pytest programs/atx-query/tests/test_originals.py programs/atx-query/tests/test_original_cli.py \
  --basetemp "$HOME/.hermes/cache/scratch/originals-pytest"
```

Behavioral RED/GREEN and metric/mutation commands/results are recorded in the
parent-owned development evidence log. Initial missing-module errors are tracked
separately, not treated as integrity-contract proof. Offline boundary fixtures are
not provider acceptance. Parent-owned RustFS receipts and independent review are
separate gates; no claim is made of production IAM, archive deployment or Spaces
compatibility.
