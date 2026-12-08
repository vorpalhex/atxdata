# Live civic MCP — operational handoff

## Endpoint and scope

`https://atxdata.vorpalhex.dev/mcp` is an anonymous Streamable HTTP MCP endpoint. Configure that URL in a native MCP client; no API key, account, custom session header or separate bootstrap call is required. A browser GET is not an application UI. Only `/mcp` is proxied.

Public corpus `archive` points to `legistar_documents`, physical snapshot `atxq_legistar_documents_3b6b3b392ef840a3`: 1,141,186 chunks and 366,067 searchable documents across all gathered families. Exact-original catalog: 11,336 originals; 348,206 synthetic-row mappings to 37 captures. Acquired is not complete: retain the acquisition/semantic-validation caveats in DEPLOYMENT.md. Metadata IDs are synthetic, not original files.

## Machine and release

- DigitalOcean Droplet `627479971`, `atx-query`, `165.227.74.98`, nyc3; stock Debian 13 amd64, Basic Regular `s-2vcpu-4gb`, 80 GB disk. No custom userdata/host-key attestation framework.
- Existing registered SSH key. Ordinary first-use trust was selected by the operator; subsequent SSH is strict against the task-owned homelab secrets known_hosts file. Do not describe TOFU as independently authenticated host-key provenance.
- Astra (`gpt-6.2-astra`) audited the live machine and cloud firewall, then independently verified remediation of pending kernel/OpenSSL security updates after reboot. Kernel `6.12.121+deb13-amd64`, OpenSSL/libssl `3.5.10-1~deb13u1` at that checkpoint. Preserve current versions through security maintenance rather than treating these as permanent pins.
- Release root: `/srv/atx-query/releases/civic-3b6b3b392ef840a3`.
- Compose project: `atx-query`. Backend volume: `atx-query_manticore-data`; Caddy volumes: `atx-query_caddy-data`, `atx-query_caddy-config`.
- MCP image `atx-query-mcp:civic-release-dates-reviewed`, verified image ID `sha256:3d7da868e5622251241a83d457ec047e30f9137a9e6cffa37edee245b836cbcf`. It is locally loaded, not a registry-published tag. Image platform/config and ordered RootFS layer digests were verified. No registry push or repository push was performed.
- Manticore and Caddy use the immutable image references in compose.yaml. Do not rebuild the full index on this small serving host.
- Runtime reader file `/etc/atx-query/runtime.env`, root 0600 inside root 0700 directory. Only reader credentials went to the node; publisher/operator credentials remain in existing homelab age-backed custody. Never print normalized Compose with actual secrets or Docker environments.
- Catalog `/srv/atx-query/catalog/originals.sqlite`, 0444, directory mounted readonly. Publish a new checkpointed catalog atomically in that directory; do not mutate a live reader inode or discard WAL state.

## Operation

From the release root, as the authorized administrator:

    docker compose -p atx-query -f compose.yaml -f deployment/compose.production.yaml --env-file release.env --profile https ps
    docker stats --no-stream
    free -m
    df -h /

For a scoped recreation, add `up -d --no-build --pull never --no-deps <service>` to the same Compose prefix. Never use `down -v`, volume prune or remove unrelated services. The restored volume was created before Compose and may produce an existing-volume provenance warning; do not delete it to silence the warning.

Backend HTTP and MCP readiness are loopback-only on 9308/9309; only Caddy 80/443 is public. Cloud firewall `8c2e364d-4612-49f1-af39-419dc35a7f1c` applies via tag `atx-query`; SSH is restricted to the current admin /32. Update that scoped source deliberately if the operator's public IP changes; do not open it globally. Tailscale remains a later operator-selected management improvement.

Resource ceilings: backend 2816 MiB/2 CPUs, MCP 256 MiB/0.5 CPU, Caddy 128 MiB/0.25 CPU, combined RAM+swap equals RAM. Actual host RAM is below nominal 4096 MiB. Bounded native queries and restart tests passed; sustained concurrency/capacity is not promised. Single-backend admission can return `busy`; retry once the active work completes. Search rate is 200/session and 800 global weighted units/minute, hybrid cost two. Original issuance is 20/session and 80 global; issuance limits do not cap replayed-download egress.

## Acceptance and TLS

Private and public native SDK runs each passed 106 checks, including all 11 kinds, source-specific date filters, keyword/semantic/hybrid/context, expected concurrency backpressure and four financial capture downloads. The public run made 42 calls and verified 24,554,563 downloaded bytes by SHA/length/MIME/version and unique JSON source row IDs. An actual Codex CLI public-MCP run recorded six successful search/context calls and one expected synthetic `no_original`, without shell fallback or signed URL issuance. Preserve the initial harness failures and their corrections; do not relabel them product failures or fabricate zero-error traffic.

Only approved A record `1818766008` was changed to the new node, TTL 300. Public Google and Cloudflare DNS readbacks agree. Controlled leaf is RSA-4096; trusted TLS/hostname validation and forced TLS 1.3 `X25519MLKEM768` negotiation passed with OpenSSL 3.6.5. Certificate authentication is classical. The provider CA's RSA-2048 intermediate and Spaces RSA-2048/classical-X25519 transport are audited provider exceptions, not PQ certificate authentication. Preserve Caddy ACME storage for renewal; recheck actual leaf/group after renewal or image/provider changes.

Public readiness, SQL/admin and slash-suffixed MCP paths return 404; foreign Origin is rejected, oversized bodies are rejected, HTTP redirects to HTTPS, and backend/admin/Docker API ports did not connect from the tested external vantage. An unmatched foreign Host receives Caddy's empty 200 with no MCP content/session, not an explicit 4xx; this is recorded honestly rather than counted as HTTP-status rejection.

## Recovery and emergency containment

Verified transfer archives and the catalog remain in `/srv/atx-query/staging`; original source archives and the private release evidence remain on the operator's trusted workstation. The index archive SHA256 is `b31dc37ae3f48c8ad017f126ae5b57af7a4e8c637903b43788ac5d080121cd5b`. The full index was actually restored into a fresh volume and served successfully; counts and catalog integrity survived a backend/MCP restart.

To contain the public service, stop only Caddy using the same Compose prefix. Retain backend/catalog volumes and ACME data. Disabling the frontend prevents new URL issuance but does not revoke already issued bearer URLs; emergency provider revocation must target the runtime key deliberately, without deleting originals or disabling the independent publisher/operator identities.

Immutable artifact/capture receipts remain in private release evidence. Restore index/catalog into a separate volume/directory, verify hashes/schema/counts and client behavior, then promote; never overwrite the only retained good copy.

Failed provisioning disks remain as private snapshots `258395263`, `258395311`; failed Droplets were deleted after verifying those snapshots to stop overlapping compute charges. Snapshot retention/removal needs a deliberate decision; do not delete them incidentally.

## Remaining operational observations

- Final post-deployment Astra readback approved continued operation with no blocking machine/public-boundary finding. Backend cgroup memory-limit `max` events occurred, but no OOM; correlate pressure with real latency/errors before changing the selected budget.
- Guest DO telemetry was not active at review; do not claim dashboard memory/disk alert delivery. Direct SSH/free/df/Docker counters were exercised.
- Billing-alert delivery/threshold is not verified. Existing notification destination is in the private operator checklist; alerts are not hard spending caps.
- LLMNR was enabled but blocked by the public cloud boundary; disabling it is a nonblocking hardening follow-up.
- No sustained saturation or global quota-exhaustion test, independent second SSH vantage, corpus completeness claim, OCR repair or fabricated original is implied by launch acceptance.
