# Access, publication, delivery and retention operations

These are local implementation contracts, not rollout approval. The API, delivery worker and operator preview use the same [database selection and schema checks](../packages/libs/server/src/db/README.md). Use isolated synthetic data for tests. Do not start a worker against a live queue to verify an installation: starting one can send pending events.

## Credentials and access

Use separate server-side bindings. Never put values in source, argv, browser bundles, images, example commands, audit notes or reports. Production, Sandblocks or a configured authority requires scoped access. `DOTLOCKER_TENANCY_MODE`, if set for human access, must be `enforce`. Off/shadow is not a fallback. No email matching, single-account adoption, automatic verification, first-login bootstrap or legacy grant copying is supported.

| Binding | Operator review |
| --- | --- |
| `TENANCY_APPLICATION_TOKEN` | Dedicated private application credential alongside verified Keyname proof for server-pinned `dotlocker` user operations. |
| `TENANCY_DOTLOCKER_SERVICE_TOKEN` | Separate verifier credential for project keys. Do not reuse the app or generic service credential. |
| `DOTLOCKER_TENANCY_ORGANIZATIONS` | JSON object mapping exact local organization slugs to approved, unique Dotlocker Tenancy organization IDs. |
| `DOTLOCKER_TENANCY_PROJECTS` | JSON object mapping `<org>/<repo>` to unique project IDs owned by that organization. |
| `DOTLOCKER_TENANCY_KEY_POLICIES` | JSON array of `{keyId, organizationId, projectId, org, repo, scopes}`. Exactly one policy for a key. Scopes are `{path, access}` records under the exact project. Use IDs, never key plaintext. |
| `DOTLOCKER_MANAGED_RUNTIMES` | JSON array of exact `<org>/<repo>/<runtime>` strings requiring one ciphertext `.env` and prohibiting public sharing. Independent from release protection. |

Only `https://tenancy.keyname.dev` is permitted for real integrations. Keyname proof is verified against `https://api.keyname.dev`. Confirm the production protocol, registered application, credentials, owners, membership and project bindings with the authority owners before rollout. Local fixtures use mocked responses. A healthy API does not verify those prerequisites. Exclude old unscoped authority processes connected to the same data under separate review.

A project deployment reader needs `dotlocker:metadata:read`, `dotlocker:secrets:read` and `read` on the exact runtime subtree. It cannot publish. The scoped Settings page shows the user's sessions, not locally issued project keys. A member with readable runtime access may request review for 1, 4 or 24 hours when the authority permits write but a local grant is missing. Inspect the `access_request` audit notice, its requested deadline and the actor. HTTP 202 is **not a grant**. No automatic approval, expiry or permission mutation is implemented. Do not substitute a permanent grant for a temporary request.

In **Settings → API keys & sessions**, verify the organization and session ID before revoking a browser session. Revoking **This browser** ends the current Dotlocker session. If the list cannot be verified, check the signed-in identity and organization, then use **Refresh credentials**. A failed request is not proof that a change was rolled back. For standalone issuance, reconcile the key list before retrying; the one-time value cannot be recovered from a listing.

### Standalone provisioning only

Direct user and grant provisioning through the CLI is SQLite-only; review schemas and backups first. [Development storage initialization](SANDBLOCKS-DEPLOYMENT.md#development-storage) creates no users, memberships or product grants. `user create` reads a private `DOTLOCKER_PASSWORD` binding. `token create` requires the parent to supply a dedicated private descriptor 3 and set `DOTLOCKER_TOKEN_FD=3`. For an explicitly enabled standalone password flow, client `login` requires private `DOTLOCKER_PASSWORD` and `DOTLOCKER_LOGIN_FD=3`. Use a trusted secret supervisor with its own private pipe or socket, or an empty, single-link owner-only file opened exclusively in private storage. Never send output to a terminal, shared descriptor, diagnostic capture or repository file. The operator receives no plaintext on stdout. A local credential is not a Keyname proof or Tenancy key.

Choose short expirations and literal runtime subtrees. Require independent read and write scopes as needed. The actor and applicable owner must have structural grant coverage when a session issues or edits keys. For a broad write, organization-admin grant or write-capable repo grant, require separate review and `--confirm-broad-write` (HTTP: literal `confirmBroadWrite: true`). Confirmation does not authorize an otherwise denied operation. Treat expiry and rotation reminders as prompts for the owner, not an instruction to rotate.

## Protected publication

An operator can set `DOTLOCKER_RELEASE_POLICY` to a JSON array of exact namespace rules. For example, this **freezes publication** for the named runtime:

```json
[{ "org": "acme", "repo": "portal", "runtime": "preview", "approvals": [] }]
```

Omission or an unlisted namespace means normal authorization, **not** a default freeze. Review the effective rule set on every writer. Missing or outdated policy on a second writer is unsafe. Invalid rules and duplicate namespaces fail startup. Only a separate operator review may supply approvals; there is no REST self-approval. For a reviewed change, bind all of:

- `publisher`: `{kind: "subject", id}` for the verified Keyname subject or `{kind: "local-token", id}` for a standalone token record ID, never the bearer value.
- `treeHash`: full canonical SHA-256 of the reviewed manifest. Verify the exact draft, upload plan or historical manifest. `expectedParentHash`: full current head, or JSON `null` for the first version.
- `source`: `draft`, `upload` or `restore`. Only restore also requires `restoredFrom`, the exact source version, even when another version has identical bytes.
- `expiresAt`: a short deadline in Unix milliseconds. Publication checks expiry again under the writer lock. This is a static allowlist, not a signature, one-time approval service or permission grant.

An HTTP 409 means re-read the head and drafts and obtain fresh review; 403 is not retry authorization. `projection: pending` means the immutable publication succeeded. Repair only the matching current head with `POST /v1/runtimes/<org>/<repo>/<runtime>/projection` and `{hash}`. A rollback restores content by a new publication if different; it does not change a stable route. For prepared vs running provenance and the default **unknown** state, see [deployment evidence](SANDBLOCKS-DEPLOYMENT.md#evidence-not-a-configured-hash).

## Signed webhooks

`dotlocker serve` queues matching audit events. It does not send HTTP callbacks. The **separate** `dotlocker webhook-worker` command requires an existing compatible database and the private operator setting `DOTLOCKER_WEBHOOK_DESTINATIONS`. This is a nonempty JSON array with one record per authorized destination:

| Field | Meaning |
| --- | --- |
| `org` | Exact Dotlocker organization slug |
| `url` | Full canonical HTTPS URL, including path. DNS host on 443; no credentials, queries, fragments, IP literals or redirects. Never put secrets in a path. |
| `address` | One independently approved public IPv4 address for the TLS connection. The original host is still used for SNI, certificate verification and Host. |

No wildcard, duplicate or private-network pins. The worker does not resolve DNS at delivery time. An operator must review address changes, egress controls and the effective binding before restarting. A missing or malformed policy prevents startup. A destination without a matching pin fails delivery. Configure a complete policy for the queue: separate workers with disjoint policies can claim one another's work.

An organization-admin session can create and pause endpoints in **Settings → Webhooks**. Store the one-time signing secret privately at the receiver. A pause holds queued rows; it cannot retract a request already in flight. Deleting an endpoint cascades to its delivery history. Do not delete endpoints to resolve delivery failures.

### Receiver contract

1. Retain the exact request bytes. Reject malformed or stale `X-Pluto-Timestamp` (Unix seconds) according to the receiver's replay window. Verify `X-Pluto-Signature` as `sha256=` followed by the lower-case hex HMAC-SHA256, keyed by the signing secret, over the timestamp, a literal period and the raw body. Use constant-time comparison.
2. Verify the signed JSON `org`, `event` and `id`; the last two must match `X-Pluto-Event` and `X-Pluto-Delivery`. The event name is `pluto.<action>`. The payload contains audit metadata, not application file bytes. Treat paths, actor information and source diagnostics as private.
3. Deduplicate the signed delivery ID durably with the receiver's side effect. Return 2xx only after accepting the event. **At least once** means a crash after acceptance but before database completion can repeat an event. Retries and explicit replay retain the same ID and body and sign each attempt again. Do not depend on delivery order.

The worker admits at most four deliveries per batch with 30-second leases and ten-second request deadlines. A later lease fences an earlier completion. Transport errors, 408, 429 and 5xx retry after 1, 2, 4 and 8 seconds, for at most five sends per cycle. Other non-2xx responses, blocked destinations and exhausted attempts become failed rows. SIGINT/SIGTERM stop new batches and drain admitted attempts. A database failure terminates the worker; reconcile storage, then let leases expire before retry. API readiness does not measure worker freshness or backlog.

**Deliveries** lists the latest 50 outcomes. Refresh to see current attempts. Confirming **Replay** posts to `/v1/webhooks/<id>/deliveries/<delivery>/replay`. HTTP 202 means queued, not delivered. The server rechecks the admin session, organization, endpoint, failure state and original destination. Replay resets the attempt budget and records an audit entry. Legacy rows without destination proof and rows for a changed URL cannot be redirected or replayed. Diagnose a blocked destination with the operator before replaying. Never share receiver bodies, credentials or signing material in diagnostic reports.

## Projection checks

The admin **Storage** screen compares each published head (including empty heads) and unversioned file metadata with the path cache. Pending draft additions and tombstones on a versioned runtime are not storage drift. Up to 100 missing and 100 unexpected paths are shown for the current organization. Recheck after concurrent changes. This does not inspect file bytes, verify integrity, classify garbage or authorize cleanup. A denied or incomplete refresh is not evidence of an empty result. S3 path listing fails closed on invalid pagination, duplicate or out-of-prefix keys, more than 1,000 cursor advances, more than 100,000 paths or a 60-second timeout.

If a write fails during a path-cache update, the metadata transaction and audit may already have committed. Re-read the authorized draft or published head before retrying; a tombstone still suppresses the legacy path fallback. For a committed head, a permitted writer can repair the cache with `POST /v1/runtimes/<org>/<repo>/<runtime>/projection` and the exact current `{hash}`. This rebuilds paths, including file/directory changes, without appending a version. Resolve invalid listings, links or missing blobs before retrying. A head change, expiry or storage failure can interrupt repair. Recheck the head and paths; never infer successful activation from projection status.

## Retention preview

`dotlocker retention-preview --grace-days 7` is a server-side, aggregate, read-only inventory, not an HTTP or MCP operation. The default is seven days; accepted range is 1–3650 whole days. Use an isolated, consistent copy of the selected database and its matching filesystem or S3-compatible store. It reads canonical blob metadata, not file bytes. It does not create a SQLite database, change any application rows, write objects or provide a delete command.

- `protected`: all immutable manifest references (not just heads), live drafts, linked digests and unexpired uploads. Keeping **all** published history protects snapshots selected by deployments and rollback targets without guessing which service is running.
- `grace`: recently released references. The later of the last expiry/deletion across **all** organizations and the object's modification time must be older than the cutoff.
- `untracked`: unknown provenance, never assumed disposable. A mutable projection without a metadata record is a separate integrity finding, not an eligible blob.
- `candidates`: counts and bytes only for expired uploads and deleted drafts whose shared digest has no stronger reference. Missing protected objects set `candidates` to null and the CLI exits nonzero. Invalid metadata, malformed entries, links, incomplete pagination or exceeding the safety bounds (100,000 blobs or references) fail the scan.

The database snapshot and object listing are **not** an atomic cross-store view. A preview cannot authorize deletion, establish integrity of the bytes, or certify running deployment references. Live cleanup, selective history expiration and migration are outside this contract. Rehearse backup and recovery independently before considering any separate maintenance operation.
