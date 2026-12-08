# Ingestion

AI-assisted contribution intent: turn explicitly supplied civic archives into a
verified, rerunnable keyword/semantic index without changing the originals or
publishing operator data/configuration in this repository.

## Requirements

- Python 3.11+ and uv; `uv sync --frozen` installs the locked Python dependencies.
- Docker/Manticore from this program's Compose service, or an explicitly supplied
  Manticore 29.9-compatible HTTP origin. Native semantic inference uses its local
  ONNX support; no paid embedding API or API key is required.
- Poppler's `pdftotext` is recommended; PyMuPDF is a PDF fallback.
- For legacy `.doc`: install `antiword` on Linux, or use macOS `textutil`.
  Missing extractors fail explicitly rather than silently dropping files.

Model weights/tokenizers download from Hugging Face on first use. Source documents
are never fetched from their URLs. Document embedding inference runs locally on
Apple MPS/CUDA when available, otherwise CPU; Manticore performs query inference.

## Full run

The paths below are examples relative to this program's directory. Supply your
own archive files; `data/` is Git-ignored. Never commit original documents or
runtime output.

```sh
uv sync --frozen
docker compose up -d --wait
uv run --frozen atx-query-ingest ingest \
  --work-dir data/runtime \
  --legistar-db data/example-archives/legistar/data/legistar.sqlite \
  --legistar-db data/example-archives/newer-legistar/data/legistar.sqlite \
  --civicclerk-db data/example-archives/travis/civicclerk.sqlite \
  --documents data/example-archives/budget/proposed-budget.pdf
```

Repeat source flags as needed. `--documents` accepts an individual original or an
originals-only directory; directories are recursive. It does not distinguish an
original Markdown document from an analyst's Markdown report. Select individual
PDFs when their neighboring files are derived analysis. Hidden directories,
`node_modules`, and symlink traversal are excluded.

Each `ingest` is a **complete snapshot of the supplied source set**, not an append
operation. Supply all desired archives on every refresh; passing only a new meeting
would publish only that subset. Existing snapshots are retained, not deleted.

For relocated Legistar/CivicClerk archives, add explicit mappings. In this
example, `/old/archive/documents` is a non-resolving placeholder for a prefix
stored in an archive database, not a directory to create or read:

```sh
uv run --frozen atx-query-ingest prepare \
  --work-dir data/runtime \
  --legistar-db data/example-archives/legistar/data/legistar.sqlite \
  --path-map /old/archive/documents=data/example-archives/documents
```

Longest-prefix mapping wins. No workstation paths, database locations, hostnames,
credentials, or actual archive content are baked into the program.

## Native Socrata and county-documents archives

Both new flags are repeatable, explicit offline sources for `prepare`/`ingest`:

```sh
uv run --locked atx-query-ingest prepare --work-dir data/runtime \
  --socrata-archive data/example-archives/socrata/archive \
  --county-documents-db data/example-archives/council/city-archive/documents.sqlite
```

`--socrata-archive` takes the native root containing `data.sqlite` and
`transport/state.sqlite`; HTTP response `.body` files remain under `transport/`.
It supports Austin spending (`8c6z-qnmj`), contracts (`84ih-p28j`), purchase
orders (`3ebq-e9iz`), and council votes (`3c89-i35a`). Every supplied snapshot
must be complete. The adapter verifies frozen selection/run/source identity,
retained catalog membership, start/end count and schema revision, terminal empty
page, ordered page inventory, exact raw row derivation, opaque row IDs, and each
corresponding capture's HTTP URL, successful attempt, SHA256 and byte size.
Count/revision consistency is not a transactional upstream snapshot guarantee.
The native `where` selection is preserved, not widened or silently replaced.

Rows are synthetic inline metadata (`metadata:` document IDs, page zero), not
original documents. Field names, decimal scales, leading zeros and IDs survive;
number tokens are represented losslessly as strings, as in the native collector.
The shared date filter uses `chk_eft_iss_dt` for spending, `award_date` for purchase
orders, and `meeting_date` for votes. Contracts have **no projected award date**;
all source date fields remain literal searchable metadata, including unusual
upstream dates. Build/retrieval dates are not substituted for transaction dates.

`--county-documents-db` takes the native county-documents SQLite database, also
used by the gathered City Council archive. It selects registered PDF captures,
not directory contents, wire duplicates, or analyst reports. Published versions
are preferred; complete HTTP attempts with registered, promoted, hash/size-checked
PDF candidates are the fallback. URL/date/kind come from corresponding archive
observations; missing dates remain absent. A `.candidate` is extracted by its PDF
signature, in place: no renamed copy or source write is needed. Metadata labels
`published-validation-record` and `byte-verified-unvalidated` distinguish retained
validation records from byte-only evidence. Existing validation JSON is retained
unchanged; inclusion is **not** a claim of semantic validation or a repaired pass.
Publication of all gathered PDFs, including the latter, requires source-owner
approval (approved for this launch).

All database reads use `mode=ro`, query-only transactions and SQLite's normal WAL
visibility, not `immutable=1`. There is no source HTTP request, migration, source
writer, or new acquisition behavior. Supply the complete intended source set on
every run; native sources do not use the Legistar/CivicClerk path-map convention.

`manifest.json.original_captures` inventories exact original capture IDs
(`sha256:<hash>`), hashes, byte sizes and paths. `derived-originals.jsonl` maps
each synthetic row's `derived_document_id` and source row/asset/snapshot identity
to its `original_document_id`; its path/hash/count appear in the manifest.
Chunk provenance also retains this link and original capture path/hash. The
original for a tabular row is the entire **upstream HTTP page**, never a
reserialized row JSON document. Preparation rechecks capture bytes after source
discovery. The exact-byte original catalog/get-original contract is unchanged:
metadata IDs cannot be registered as originals. A deployment must register the
capture hashes with explicit configured corpus labels and project row links to
those capture IDs before exposing original-download links. This adapter does not
change MCP or implement that deployment projection.

## Separate/checkpointed phases

```sh
# Same source flags as the complete run; no Manticore writes.
uv run --frozen atx-query-ingest prepare --work-dir data/runtime \
  --legistar-db data/example-archives/legistar/data/legistar.sqlite
uv run --frozen atx-query-ingest encode --work-dir data/runtime
uv run --frozen atx-query-ingest index --work-dir data/runtime \
  --url http://127.0.0.1:9308 --table atx_documents
```

`prepare` validates output/source separation before writing, checks extraction-cache
content checksums and extractor identity, deduplicates exact file bytes, preserves
all source references and observed document/meeting dates, and chunks at page boundaries
within 254 WordPiece tokens with 32-token overlap. Chunk IDs depend on document
content/page/chunk text, not discovery order. Registered meeting/item metadata is
also searchable. Related matter dates remain separately labeled metadata rather
than being asserted as attachment dates. Public source URLs take precedence over
local duplicate-copy URLs. Database reads are read-only transactions; archives are not migrated.

Chunking policy `wordpiece-pages-layout-v2` preserves extracted spaces, tabs,
line endings, blank lines and indentation instead of collapsing whitespace.
Inter-token whitespace belongs to the following token window, so spacing is
retained even at chunk boundaries; overlap still repeats source text. NUL bytes
are removed as before, and whitespace-only pages emit no chunks. Token budgets
are checked again on each exact emitted body, including WordPiece boundary cuts.
This preserves layout supplied by the extractor; it does not reconstruct table
cells, repeat table headers, keep whole rows together or interpret redlines.

The version change intentionally changes chunk IDs and snapshot identity. Existing
indexed text is not repaired by updating this code or restarting MCP. Re-run
`prepare`, `encode` and `index` against the complete existing source set, preferably
in a separate work directory, and validate the new snapshot before publication.
Verified extraction caches may be reused; old vector snapshots must not be relabeled
as the new corpus. No additional document retrieval is needed, and original bytes
remain unchanged. Retain the previous published snapshot for rollback.

`encode` uses normalized 384-D MiniLM document vectors. The default encoder is
`sentence-transformers/all-MiniLM-L6-v2` at revision
`1110a243fdf4706b3f48f1d95db1a4f5529b4d41`. A completed cache is hash-checked before
reuse; partial encoding resumes only after checksum, shape and unit-normalization
checks on the flushed prefix. Revision overrides must be immutable lowercase
40-hex commit IDs, not branch/tag names. Preparation records tokenizer identity
and encoding rejects a different tokenizer/model revision. A changed corpus is
encoded as a new complete vector snapshot. `--device cpu` disables GPU selection.

`index` builds an owned physical `atxq_<alias>_<snapshot>` table using idempotent
bulk replacements, flushes/optimizes, checks row counts, and tests native ONNX
query/document embedding compatibility. Only then does it update the stable
`atx_documents` distributed-table alias, with read-back verification. Readers keep
the previous snapshot during builds; failed builds do not replace it. An unchanged
complete snapshot skips re-upload. Unrelated/plain tables are not overwritten.

The default native query model is `Xenova/all-MiniLM-L6-v2`; its downloaded cache
lives in the Manticore data volume. Preserve this cache with backups. Unlike the
explicit encoder revision, the native model is selected by repository name; the
self-match gate detects incompatible query/document weights before publication.
Changing encoder/query models requires a compatible pair, a new snapshot and a
successful gate. Speed and self-match are not human relevance validation.

Only one ingestion writer per alias is supported. The work-directory file lock
prevents overlapping runs using that directory, not writers on other hosts/workdirs.
The script never drops old snapshots. Retained physical tables consume disk and
can also retain index memory; repeated updates are not a promise of a fixed 1 GiB
footprint while every old snapshot is kept. Inspect `SHOW CREATE TABLE atx_documents`
and take backups before manually retiring old physical tables.

## Canonical kind filters (index schema v2)

Prepared `corpus.jsonl` retains native source roles, including capitalized county
roles. `index` alone projects the top-level role to the public filter grammar
`[a-z][a-z0-9_-]{0,63}`: lowercase the role and replace each run of ASCII spaces
with one hyphen. Existing underscores and hyphens remain literal. This is
projection version **1**, not a source-family allowlist or a semantic reclassification.
Unsupported/empty/non-string roles fail preflight before opening a backend writer;
no family or row is silently dropped. Leading/trailing spaces and other whitespace
are not trimmed or guessed away.

| Native top-level kind | Indexed `kind` filter |
| --- | --- |
| `Agenda`, `agenda` | `agenda` |
| `Agenda Packet` | `agenda-packet` |
| `Minutes`, `minutes` | `minutes` |
| `Transcript` | `transcript` |
| `matter_attachment` | `matter_attachment` |
| `meeting`, `meeting-item` | unchanged |
| `spending`, `contract`, `purchase-order`, `vote` | unchanged |

In particular, an agenda packet is **not** silently reclassified as `backup`,
and an attachment keeps its native `matter_attachment` category. Indexed
`source_kind` preserves the exact native top-level role; `provenance` retains
every native reference and its role unchanged. The single-valued filter applies
to the selected top-level role, as before; it does not assert that every duplicate
reference has that role or provide an any-reference role filter. Chunk IDs,
document IDs, source URLs, dates, text and row-to-original links are unchanged.
Financial dates still have their source-specific meanings described above, not
Council meeting semantics.

`indexed.json` and the owned snapshot's state `details` expose `kind_projection`:
`version`, `native_to_filter`, `native_chunk_counts`, and `filter_chunk_counts`.
These are **chunk counts**, not document or reference counts. The inventory is
computed in one bounded-memory preflight scan while hashing the exact corpus
bytes. Snapshot identity binds the projection metadata/version, schema version,
prepared `input_id`, `corpus_sha256`, vector identity and query model. A schema-v1
snapshot is never reused as schema v2 merely because the prepared input is the same.

No preparation rebuild or re-encoding is needed for this index-only change:
reuse the verified prepared corpus and compatible verified vectors without
rewriting their bytes or metadata. Encoding consumes unchanged bodies and has no
kind projection. A new full `index` build is required to obtain the projected
fields; existing live tables are not migrated in place. Build and validate a
candidate alias under the deployment gates before promoting it; retain the old
snapshot for rollback.

MCP configuration/discovery remains a separate deployment responsibility. Set
`MCP_PUBLIC_KINDS` from the actual `filter_chunk_counts` keys, including county,
attachment and financial kinds; the default `agenda,minutes,backup,transcript`
does not describe the mixed corpus. Native spellings such as `Agenda Packet`
cannot be supplied to the lowercase public filter grammar. This Python change
does not modify MCP result projection or expose `source_kind` automatically;
clients needing native roles must use preserved provenance until that frontend
projection is explicitly implemented.

## Runtime artifacts and failures

### Explicit original-only exception

An operator-approved original whose text cannot be extracted can remain available
as exact original bytes without blocking the complete source snapshot. On
`prepare` or `ingest`, repeat `--original-only 'sha256:<64 lowercase hex>=REASON'`
for each approved file. Supply the **same complete source set**; do not remove its
family or replace/repair the source PDF. Reasons must contain nonblank text and
be at most 500 characters. IDs must identify a supplied, byte-verified file;
unknown IDs, metadata IDs, malformed IDs and duplicate flags are refused before
runtime output/model loading. The Python `prepare` API accepts an optional
`original_only={document_id: reason}` map.

Only extraction is skipped: source path, archive schema, size and hash validation
remain mandatory. The original remains counted in `unique_files`, its provenance
and any original-capture inventory remain intact, and original publication must
still include it. It emits no searchable chunks, fake empty pages, or extraction
cache. `audit.jsonl` records `status: original_only` and the approval reason, not
`extracted` or `empty_no_text`; `manifest.json.original_only` records the per-ID
approvals and binds them into `input_id`. Changing a reason changes that identity.
Unlisted extraction errors still fail closed. This is not semantic validation,
OCR, source repair, acquisition, or permission to omit other gathered originals.
The extractor implementation and valid extraction-cache identities are unchanged.

Keep `--work-dir` outside the public checkout (or in its ignored `data/` directory).
It must not be inside a `--documents` source tree. It contains original-derived
text and provenance, not just disposable counters:

- `manifest.json`, `corpus.jsonl`: frozen input identity, counts and searchable chunks.
- `audit.jsonl`: duplicates/provenance, missing files, checksum mismatches,
  unsupported/non-text files, extraction failures and not-downloaded references.
- `extracted/`, `models/`: local extraction and model caches.
- `vectors.npy`, `vectors.json`, `encoding-progress.json`: vectors/checkpoints.
- `indexed.json`: verified target/snapshot and table status.
- `runs/*.json`: unique run IDs, timestamps, success/failure and results.

Missing downloaded files, hash mismatches and extraction errors abort before
publication. Unsupported formats and image-only/empty PDFs are explicitly audited
and excluded. No OCR is performed. PDF tables/reading order remain imperfect;
source citations are essential. `page` is a physical PDF page, a slide/sheet for
PPTX/XLSX, or a logical text unit otherwise; zero denotes inline meeting metadata.
DOCX includes headers/footers/footnotes/endnotes as supplemental logical units, not
rendered pages. Spreadsheet formulas are not evaluated.

Use larger temporary Manticore CPU/RAM limits for large builds if needed; the
1 GiB search default is not a proven index-build limit. Match `threads` in the
Manticore config when changing its CPU quota, then restore serving limits after
successful indexing. Neither source data nor deployment overrides belong here.

## Query and test examples

```sql
SELECT id,title,body,source_url,page,provenance FROM atx_documents
WHERE MATCH('nonprofit grants') LIMIT 10;
SELECT id,title,body,source_url,page,knn_dist() FROM atx_documents
WHERE knn(embedding,'programs that support people leaving homelessness',
          {ef=1000,early_termination=0})
LIMIT 10 OPTION embeddings_threads=1;
SELECT id,title FROM atx_documents WHERE meeting_dates=20261008 LIMIT 10;
```

```sh
uv run --frozen pytest -q
# Explicit opt-in: creates/removes only a uniquely named Docker project/volume,
# downloads real local model weights, and tests native semantic alias publication.
ATX_QUERY_DOCKER_TESTS=1 uv run --frozen pytest -q tests/test_index_integration.py
```

No MCP frontend, scheduling, source backfill, public endpoint or authentication is
implemented by this command. Those remain separate concerns.
