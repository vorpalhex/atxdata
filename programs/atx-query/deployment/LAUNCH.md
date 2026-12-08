# Single-node live launch runbook

Status: configuration preparation only. Read ../TODO.md for operator inputs and ../DEPLOYMENT.md for all release acceptance gates. No resources have been created or public exposure authorized by this file.

## Decisions and measured limits

Use one Basic Regular DigitalOcean `s-2vcpu-4gb` node (4 GiB, 2 vCPU, 80 GiB disk, $24/month) and the existing Spaces subscription. The operator accepts downtime and wants to scale upward only if necessary. No HA, Kubernetes or managed database.

The profile sets Manticore to 2816 MiB / 2 vCPU with two search/inference workers; MCP to the existing 256 MiB / 0.5 vCPU; Caddy to 128 MiB / 0.25 vCPU. Container RAM ceilings total 3200 MiB, leaving 896 MiB of a nominal 4096 MiB host for the OS and other overhead. This is a candidate budget, not a proven working set; host-available memory will be lower. CPU limits are ceilings, not reserved dedicated cores. Combined RAM+swap equals RAM per container, so no extra container swap is allowed. Do not raise limits silently or use swap to disguise persistent memory pressure.

## 1. Close agent-owned release gates first

1. Preserve the prepared complete corpus and its identities: 1,141,186 chunks / 366,067 searchable documents, including spending/contracts/POs/votes, Council and County documents, and gathered City minutes. Encode/index offline sequentially with bounded workstation impact. Do not repeat collection or publish the old smaller index instead.
2. Source-kind and capture-link code is implemented. Independent review reproduced two importer defects (missing-catalog creation and schema validation before replacement); regression-driven repairs now pass the parent's full MCP rerun (200 passed, 2 integration skips), typecheck, 40 focused Python tests and Compose normalization. Fresh independent review approved the repaired importer after 45 focused tests and source-hash verification. Publication still requires the separate live/provider/capacity gates. Schema-v2 indexing projects native roles to canonical lowercase filters (including `Agenda Packet` -> `agenda-packet`), retains `source_kind` and native provenance, and binds the projection into snapshot identity. No preparation/re-encoding is required for this index-only change. The production profile lists all complete canonical kinds. MCP search/context can expose bounded `capture_originals` locators for synthetic rows through an optional additive catalog table; metadata IDs still are not original files. Focused parent reruns passed (40 Python tests, 12 MCP tests plus typecheck). Neither fixtures nor these tests prove real provider publication, source-to-search acceptance or date semantics; verify those against the complete new index/catalog before launch.
3. Prove existing Spaces compatibility with private, versioned objects and distinct publisher/runtime identities. Full pinned GET/hash/length verification, ContentEncoding rejection, anonymous denial and write-denial for runtime are launch gates. Preserve exact originals and publish catalog membership only after verification. Do not assume the existing website bucket is private.
4. Build and smoke-test the integrated MCP linux/amd64 image; inspect its registry digest and do not publish/push without authorization. The production override removes local `build`; it requires an independently verified image. It intentionally does not provision a registry or credentials.
5. Measure final index size and working set, cold/warm startup and representative keyword/semantic/hybrid/context/original retrieval on a disposable bounded target. Before DNS exposure, repeat on the actual node. Record failures and decide whether tuning or operator-approved scaling is needed. Index rebuilding is not a background serving workload on this small node.

## 2. Prepare cloud and host after live authorization

- Read back doctl account, size availability, region, existing names, registered keys and firewall state. Reuse a registered key only after matching its fingerprint to a usable local key. Suggested host name `atx-query`, suggested region nyc3; honor actual approved bucket locality. Use a supported Debian amd64 image for the existing Ansible Docker role.
- Prepare a cloud firewall before public application exposure: public TCP 80/443, SSH only from approved admin CIDRs or an approved management network. No public 9306/9308/9309, Docker API or metrics listeners. Docker publishing can bypass host UFW policy; verify the cloud firewall and actual listeners, not UFW alone.
- Create only the authorized new Droplet; read back its exact size/region/image/key/firewall attachments. Do not reuse `manifested-edge` or touch Stronghold/Swarm. Establish its host identity through trusted provider access before enabling strict-SSH Ansible; don't disable host-key verification on mismatch.
- Use homelab-compose `ansible/setup-atx-query.yaml` with an explicit private one-host inventory. The play reuses base_host/docker_engine and overrides the role's volume-prune job with readonly disk-usage reporting. It starts Docker, not this application. Detailed commands are in homelab-compose `docs/atx-query.md`.

## 3. Stage immutable release and private reader credentials

- Store the release under `/srv/atx-query/releases/<release-id>/`, preserving the complete relative paths required by base Compose. Keep the previous release and index volume intact; no `down -v` or automatic volume pruning.
- Runtime credentials originate in homelab-compose `secrets/atx-query-runtime.env` (0600, ignored) with a scoped `.env.age` sidecar. Copy only the reader file to `/etc/atx-query/runtime.env` at 0600. Publisher identity stays off-node. Never print `docker compose config` with real env values, container environments or signed URLs.
- After the 37 mapped capture originals have real verified `archive` catalog memberships, stop the publisher and run the explicit offline importer against the writable staging catalog, with the existing original-reader configuration and `MCP_PUBLIC_ALIASES=archive=legistar_documents` loaded privately:

      bun mcp/scripts/import-capture-projections.ts archive <frozen-derived-originals.jsonl>

  Verify the mapping file hash against the prepared manifest before import; require all 348,206 records and trace row -> projected capture ID/locator -> exact original retrieval. Import replaces only that corpus's mappings atomically; it creates no original files, no memberships and makes no provider calls. Use a staging/backup catalog, not a live-reader mount, then check integrity, byte membership and repeat-import behavior before publication. Import fixture success is not provider verification.
- Stage the verified readonly catalog at `/srv/atx-query/catalog/originals.sqlite`; ensure Bun's unprivileged user can read the file and traverse the directory without allowing writes. Mount the directory readonly, not a single inode, to support controlled atomic catalog publication. Ensure there is no uncheckpointed SQLite WAL dependency.
- Restore the complete Manticore snapshot/models with the backend stopped and correct runtime ownership; verify hashes, counts and alias binding `legistar_documents` to the full snapshot. Do not assume an empty fresh named volume has the prepared corpus. Record the actual Compose project/volume names and restore command.
- Create a non-secret root-owned release env file, using production.env.example only as the schema: real hostname, image digest (`image@sha256:...`), absolute runtime env path and catalog directory. `.invalid`, `UNPUBLISHED` and `NOT-A-CREDENTIAL` examples must never be used for launch. Add a prelaunch check that rejects them and verifies catalog readability and credentials before `up`.

## 4. Parse and stage privately before opening ingress

From the deployed `programs/atx-query` directory (replace `<release.env>` with the actual file):

    docker compose -f compose.yaml -f deployment/compose.production.yaml --env-file <release.env> --profile https config --quiet
    docker compose -f compose.yaml -f deployment/compose.production.yaml --env-file <release.env> --profile mcp up -d --no-build --pull never manticore mcp

The release image and backend/Caddy digests must already be present. Backend data must already be restored. Wait for backend and MCP readiness, including the production 60-second startup hold. Verify health, corpus IDs/counts, one MCP replica, image IDs, ports, cgroup limits and reader-catalog access. Use a local/tunneled native MCP client. Check all civic families plus exact original downloads. A running container is not acceptance.

Before public ingress, take/verify index and catalog backups and an actual restore on a disposable volume. Document recovery from node loss and rollback to the retained prior snapshot/release. Pin application/schema/index compatibility; a prior container alone is not a complete rollback.

## 5. Public activation and acceptance

After operator go-ahead and passed release/capacity/storage gates:

    docker compose -f compose.yaml -f deployment/compose.production.yaml --env-file <release.env> --profile https up -d --no-build --pull never

Apply only the approved DNS record and verify public DNS, firewall attachment and trusted TLS. Only `/mcp` is proxied; backend/readiness/admin paths must not be public. Verify a real anonymous native MCP initialize/tools/search/context/original-download flow, per-family/date/capture semantics, rate controls and negative Host/Origin tests. Record latency/error/memory under bounded concurrency, restart behavior and disk growth. Preserve failed acceptance attempts.

Use existing DigitalOcean monitoring and a suitable private Beszel route if available; do not publish port 45876 to the internet. Track host available memory, OOM/restarts, disk, backend/MCP readiness, certificate renewal and pooled Spaces transfer. Billing alerts notify; they are not hard spending limits. Disabling URL issuance does not revoke already issued URLs; document provider-level emergency access controls and their effect on other shared-bucket users.

## TLS / post-quantum verification gate — not yet verified

The operator explicitly approved a practical policy after completing TODO.md: **RSA-4096 leaf certificates we control and X25519+ML-KEM hybrid key exchange where supported; audit and report provider-controlled certificate/chain exceptions before public exposure.** This supersedes the previous blanket all-certificates-PQ/no-256-bit-ECC requirement for the approved hybrid and audited provider exceptions. Classical certificate authentication must still be labeled classical, never post-quantum.

Configure controlled ingress issuance and renewal for RSA-4096, then inspect the actual served leaf's algorithm and modulus size; an RSA issuer signature does not prove the leaf key size. The pinned Caddy adapter has now been exercised with explicit `key_type rsa4096` and emits that automation policy; no public certificate has yet been issued. Existing certificates may need controlled reissuance rather than only a config edit. Preserve ACME state and avoid unnecessary issuance. Do not silently accept a smaller/EC leaf on controlled ingress.

X25519MLKEM768 is now an explicitly approved hybrid group despite its classical X25519 component. Probe actual negotiated groups rather than inferring support from configuration. Provider-controlled Spaces and CA-chain algorithms may differ from the controlled leaf policy: retain and report the precise algorithms and limitations before public exposure, without claiming that our Caddy settings control them.

- Inventory every HTTPS hop in the release: public MCP edge, any independently reachable origin/proxy hop, Spaces API endpoint and the actual original-download hostname (including redirects). Provider-controlled certificates are still in scope; document control/ownership and do not silently exempt them. This is the archive launch scope, not authorization to modify unrelated homelab certificates.
- For each hostname, record SNI, resolved destination, timestamp, probe/client version, leaf fingerprint, SAN/hostname match, expiry, full validated chain, each certificate's subject public-key and signature algorithms, and the trust anchor used. Evaluate the authentication path for post-quantum security, including client support and the root trust anchor's key; checking the leaf alone is insufficient. RSA, ECDSA and larger classical curves are not post-quantum. An unrecognized algorithm, unavailable chain or untested endpoint is UNKNOWN/BLOCKED, never PASS.
- Separately probe TLS 1.3 with a capable client restricted to `X25519MLKEM768` (or a documented standardized hybrid successor) and retain the negotiated group. Also test ordinary negotiation and the actual MCP/download clients. TLS 1.3, AES-256, a modern Caddy/Go version or a supported-groups list alone does not prove that post-quantum key exchange was negotiated. Classical-client fallback, if allowed, must be reported as such rather than counted as PQ-protected traffic.
- Record independent results per endpoint: trusted TLS/hostname validation, PQ certificate authentication, forced hybrid key exchange, ordinary-client negotiation and real-client compatibility. Recheck after certificate renewal, proxy/image changes or provider endpoint changes. Never retain private keys, ACME account secrets or signed download query strings in evidence.
- **Launch gate under the approved policy:** require trusted hostname/chain validation, the actual served RSA-4096 controlled leaf and demonstrated hybrid negotiation on controlled ingress with a capable client. Audit provider-controlled certificate/chain and key-exchange exceptions and report them before public exposure. Unsupported algorithms or missing observations remain UNKNOWN, not PASS; do not substitute self-signed certificates, disable validation or introduce an unapproved proxy. RSA/ECDSA chain elements alone are no longer the superseded blanket PQ-certificate launch blocker.

Feasibility reference: [Let's Encrypt's post-quantum roadmap](https://letsencrypt.org/2026/06/03/pq-certs/) distinguishes certificate authentication from key exchange, targets production MTC issuance in 2027, and says existing certificates are unchanged. The planned automatic-HTTPS configuration is **not evidence of PQ certificates**. Recheck actual issuer and client availability at rollout rather than treating a roadmap as shipped support.

## Local checks already exercised

    python deployment/verify-profile.py

This runs real Compose normalization against deliberately dummy sample values, asserts memory/swap caps, single MCP replica, original/catalog wiring and exact public/private bindings. It contacts no daemon and starts/pulls nothing. The initial attempt failed because the profile/env inputs did not exist; final contract checks pass after adding the profile. Ansible syntax/list-hosts checks also pass; the checked-in example resolves zero hosts deliberately. None of these proves cloud capacity, TLS, provider credentials or the deployed application's correctness.
