# atx-query

Reusable search infrastructure for civic documents. Python handles explicit archive
ingestion; the [Bun/TypeScript MCP frontend](mcp/README.md) provides anonymous,
read-only search and indexed extracted-text context for operator-selected public
corpora. Search supports explicit keyword/semantic modes and bounded, document-diverse
hybrid pages; context does not fetch source files. Both text tools share admission,
with hybrid reserving two backend-query units and other text reads one. Caddy is the
HTTPS reverse proxy. Optional [verified-original retrieval](ORIGINALS.md) adds a
separately budgeted temporary download-link tool, a Python S3 publisher and a
read-only SQLite catalog. It is disabled by default; originals are unchanged
archived bytes, never reconstructed chunks.

The default Compose invocation starts **only Manticore**, initially with an empty
persistent data volume. It does not automatically create tables, download models or
ingest data. The opt-in [ingestion CLI](INGESTION.md) indexes existing
Legistar/CivicClerk archives and original documents for keyword and native semantic
search. Frontend deployment and client/session configuration are documented in
[mcp/README.md](mcp/README.md).

## Start locally

Requires Docker with Compose v2 supporting `up --wait`.

```sh
cd programs/atx-query
# Optional: cp .env.example .env, then edit local resource/port settings.
docker compose config --quiet
docker compose up -d --wait
curl --fail --silent --show-error --data-binary 'SHOW TABLES' \
  'http://127.0.0.1:9308/sql?mode=raw'
```

The empty table list is expected. HTTP/SQL is published on loopback port 9308;
change `MANTICORE_HTTP_PORT` if it is occupied. The MySQL protocol listens on
9306 **inside the Compose network only**, for future provider/tooling use.
No replication listeners are configured. No platform is forced: the pinned
Manticore 29.9.0 manifest includes ARM64 and AMD64 images.

There is no authentication here. Do not publish raw Manticore directly to the
Internet or broaden the loopback binding without a separate security design.
The MCP service connects to `http://manticore:9308` on the project network;
Caddy terminates HTTPS in front of it. The frontend is deliberately anonymous:
configure only corpora that are safe for public search, never private archives.

## Configuration and sizing

- `compose.yaml`: Manticore enabled by default; MCP and Caddy are opt-in services.
  Named persistent volumes, bounded logs and readiness checks accompany the stack.
- `manticore/manticore.conf`: real-time mode, persistent data directory, listeners,
  one search worker and one embedding thread.
- `manticore/healthcheck.sh`: actual SQL-over-HTTP probe using the image's Bash;
  requires neither curl nor Python, a schema, nor optional Buddy features.
- `.env.example`: optional local port and resource overrides. `.env` is Git-ignored.

Defaults are a **1 GiB container RAM cap and 1 vCPU quota**, based on local
keyword/native-semantic benchmarks. `memswap_limit` equals the RAM limit, so
there is no additional container swap. CPU affinity is not pinned, for portability.
If increasing `MANTICORE_CPUS`, also update `threads` in the mounted Manticore
config; Compose does not interpolate this config file. The embedding thread
setting remains explicit and can be tuned independently.

These limits cover Manticore, not the OS, auth or MCP services. Index construction
was benchmarked on a larger allocation; ingestion/rebuild feasibility at 1 GiB
has not been established. Native semantic inference becomes available when a
model-backed vector column is created by the explicit ingestion CLI; Compose itself
does not choose/download a model. See INGESTION.md for model identities and caches.

The config is mounted read-only **outside** `/etc/manticoresearch` and passed
explicitly to `searchd`. The official entrypoint remains in use to initialize data
ownership; its recursive chown must not touch a read-only tracked config. Ordinary
server logs go to container stdout; full SQL query logging is not enabled.

## Persistence and shutdown

The project-scoped `manticore-data` volume holds tables, binlogs and downloaded
models. The Compose project name defaults to `atx-query`; changing it selects a
separate volume. Back up persistent data consistently before upgrades or migration.

```sh
docker compose logs --tail 100 manticore
docker compose restart manticore
docker compose down
```

`down` preserves data. **`down --volumes` deletes the index and model cache.**
The image is pinned by digest; review and test deliberate version upgrades rather
than automatically following `latest`.

## Reproducible smoke test

```sh
python3 -B test_smoke.py
```

Uses only Python's standard library and Docker. It starts a uniquely named disposable
project on a random loopback port, checks health and effective CPU/RAM limits,
exercises lexical/vector lookup on two test fixtures, verifies persistence, then
removes only its own containers/network/volume. It does not ingest actual data or
start the default project. Local runtime verification is ARM64; AMD64 support is
verified from the image manifest, not a runtime test on this workstation.

## Generic implementation vs. practical deployment

Keep reusable provider/frontend code and baseline configuration here. Keep actual
corpora, secrets, hostnames, ingress/TLS/auth, backups and operator-specific overrides
in a separate deployment repository. That repository can reference this Compose
file and supply its own overrides/config mount; do not copy private settings back
into this public baseline. No deployment repository is created by this scaffold.

[Production deployment tasks](DEPLOYMENT.md) track the required full civic release,
including spending, contracts, purchase orders, votes, Council documents and Travis
County records. Storage, IAM, uploads, ingress and operations are deployment work;
publication approval and source-preparation status are recorded separately.
