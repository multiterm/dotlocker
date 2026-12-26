# dot.locker product and platform roadmap

This is a product backlog, not a release record. [Local verification](workspace-lifecycle.md) covers Node 22 and 25, disposable PostgreSQL 16 and MinIO. The actual deployment image and storage provider, production app-scoped authority, authenticated candidate evidence, migration rehearsal and owner approval remain separate prerequisites.

## Current foundation

- Organization/repository/runtime isolation, separate read and write grants and an explicit managed ciphertext-only policy.
- Scoped human sessions require prebound verified subjects and current Keyname and Tenancy checks. Project keys use a separate online verifier and local project policy. Standalone keys are not scoped credentials.
- SHA-256 runtime trees with 64-character long hashes, 12-character short hashes, parent links, immutable manifests, and deduplicated blobs.
- Runtime history API and `dotlocker versions`.
- Staged content-addressed object uploads, atomic committed-head reads, and compare-and-swap pushes.
- Keyname-backed dashboard sessions, grants, audit records, and file metadata.

## P0 — correctness and recovery

### Atomic staged pushes — implemented

Objects stage without changing the visible runtime. The server validates the complete manifest and compare-and-swaps the head. Pulls pin a published manifest. Draft edits and projection repair do not publish. Interrupted uploads remain outside published history; retention is preview-only. Verify concurrent writers and recovery on disposable PostgreSQL and S3 before rollout.

### Historical pull, checkout, and rollback

- `dotlocker pull --version <hash>` reads an immutable tree without changing its head.
- `dotlocker rollback <hash> --expected-version <parent>` appends a restore with `restoredFrom` when the selected tree differs.
- API endpoints resolve version manifests and versioned file bytes.
- Rollback never deletes history or moves a head backward invisibly.

### Optimistic concurrency — protocol implemented

`plan` reports the parent for `push --expected-version` (`empty` for a first write). Publication requires an explicit parent hash or null on the wire. Stale parents return HTTP 409; the CLI maps a conflict to exit code 4. A restore appends to history rather than moving a deployment route.

### Hash reference resolution

Clients resolve unique 4–64 character lowercase hex references against authorized history and reject ambiguous or unknown references. Keep full hashes in reviews and deployment records; 12-character display hashes are not identity.

## P1 — lifecycle and policy

### Object garbage collection and retention

[Read-only retention preview](OPERATIONS.md) counts expired upload and deleted-draft candidates after a grace period. It protects all immutable history across organizations, including deployment and rollback references. There is no deletion path. Selective per-repository retention, tag and running-deployment evidence, safe concurrent revalidation and independently reviewed cleanup remain future work.

### First-class key policies

Represent all repositories, selected repositories, all runtimes, and selected runtimes as structured policy in addition to compiled scopes. Add source/IP restrictions, expiration policy, and machine-readable policy explanations.

### Key rotation and hygiene

Standalone key and grant changes require confirmation for broad writes. The dashboard has expiry/rotation reminders and read-only presets. Scoped write requests are time-bounded review notices, not expiring grants. Outstanding: owner-reviewed grant lifecycle, last-use evidence, overlap rotation and non-expiring-key policy.

### Commit metadata

Capture message, actor, dot.locker client version, source Git SHA, CI provider/job URL, and deployment metadata. Keep tree identity content-addressed while commit identity includes parent and metadata in a canonical format.

### Diff API and CLI

CLI, SDK, dashboard and read-only MCP compare manifest paths without fetching bytes. Retain parity as filters and pagination evolve.

### Tags, channels, and protected runtimes

Server-side [protected releases](OPERATIONS.md#protected-publication) bind a reviewed tree, parent, source, actor and deadline. Empty approvals freeze publication. History can show prepared and running evidence through the [optional signed file reader](SANDBLOCKS-DEPLOYMENT.md#optional-signed-file-reader) or an authenticated embedding. Collector rollout, replay controls, tags, signed snapshots, review lifecycle and production process attestation remain open.

### Signed versions

Clients may sign canonical manifests. Store signer identity and signature, verify on pull/deploy, expose trust policy, and support key rotation. This provides tamper evidence even if storage is compromised.

## P1 — dashboard and automation

### Admin logs

Provide an organization-admin event stream for authentication, API-key lifecycle, grants, reads, writes, deletes, pushes, versions, settings, webhook delivery, and policy denials. Include filters, search, pagination, export, actor/source metadata, and old/new version hashes. Sensitive values and API-key plaintext must never be logged.

### Webhooks

Settings provides endpoint administration, attempt diagnostics and confirmed replay. Local worker tests exercise durable audit subscriptions, destination pins, bounded retries, stable IDs, dead letters and shutdown. See [operations](OPERATIONS.md). PostgreSQL qualification, worker health and capacity evidence, secret rotation, delivery retention, test delivery and an authorized deployment remain open.

### Integrations

The catalog and `dotlocker setup` share read-only previews, required grants and pinned preparation guidance for Sandblocks, EnvX, Rune, GitHub Actions, Docker and Kubernetes. MCP requires metadata only and exposes diagnostics, authorized paths, health, history, comparison and drift over stdio. `doctor --inspect-prepared` checks structural policy and required names locally; the storage dashboard compares projection paths rather than unpublished drafts. Live consumer qualification and automated remediation remain separate work. A preview does not provision access.

### Keypost-aligned dashboard system

Match the Keypost console structure: collapsible primary sidebar, grouped navigation, compact top toolbar, page-owned headers, fixed operational footer, and a secondary Settings sidebar. Reuse and extend dot.locker `gds`, `ui`, and `ui-shared` packages instead of creating route-local design primitives.

## P2 — scale and operations

### First-class repositories and runtimes

Add repository/runtime records for empty repositories, ownership, policy inheritance, deletion lifecycle, protected runtime configuration, default retention, and display metadata. Stop relying exclusively on inferred file paths.

### Quotas and limits

Enforce object size, manifest bytes, file count, versions, total reachable storage, webhook endpoints, and requests per organization/repository. Return explicit limit metadata and reject before committing.

### Observability

Expose metrics for push latency, compare-and-swap conflicts, deduplication ratio, reachable/orphaned bytes, GC, version counts, webhook latency/failures, auth failures, and rate limits. Add structured traces around push and delivery IDs.

## Delivery sequence

1. Keep the local Node 22 and storage gates green while qualifying grouped dependency upgrades, completing shared UI coverage and verifying packed consumers independently. Repeat recovery checks on the approved target stack.
2. Resolve application registration, authority protocol and legacy ownership with the identity and product owners. Verify worker, migration and rollback prerequisites independently.
3. With separate authority, verify effective development configuration, routed authentication and process evidence before considering preview. No stable promotion is implied.
4. Extend policy lifecycle, observability, quotas, signing and tags. Keep destructive cleanup outside the read-only retention workflow.

## Security requirements

- Preserve tenant isolation at every route and database query.
- Require organization-admin access for logs and webhook administration.
- Sign webhook payloads and never return signing secrets after creation/rotation.
- Validate outbound webhook destinations and protect private network metadata endpoints.
- Use compare-and-swap for runtime heads.
- Keep immutable objects and manifests append-only.
- Redact credentials, cookies, authorization headers, file bytes, and webhook secrets from logs.
