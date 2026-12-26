# Dotlocker runtime configuration contract

This is the local implementation contract, not evidence of production support. The full package exposes the client and server separately. The CLI, SDK, dashboard and stdio MCP use the same namespace and manifest concepts. MCP is read-only. See also [the operator and consumer workflow](./SKILL.md).

## Data and trust boundaries

- A storage path is `<org>/<repo>/<runtime>/<relative-path>`. The organization matches `[a-z][a-z0-9-]{1,62}`. Other REST segments match `[A-Za-z0-9._-]{1,128}` except `.` and `..`. Paths are NFC, at most 32 segments and 1024 bytes. Absolute paths, empty segments, backslashes and NUL are invalid. Client repository/runtime selectors use `[a-z0-9][a-z0-9._-]{0,62}`. No namespace aliases or global runtime renaming.
- A manifest has at most 1024 unique files, 256 KiB per file and 32 MiB total. Reject case-insensitive file aliases, directory/file collisions, unsafe paths and private credential names. A local transfer must not follow symbolic or hard links. The HTTP request body limit is 256 KiB, including a JSON manifest.
- Never transfer private decryption keys or plaintext application secrets. The server's `DOTLOCKER_MANAGED_RUNTIMES` is a JSON array of exact namespace strings. Each listed snapshot contains exactly one nonempty `.env` with encrypted assignments. Optional public key headers are validated. Duplicate names, reserved platform overrides, malformed envelopes and plaintext assignments are rejected. Do not put sensitive data in comments, paths, labels or metadata.
- Other namespaces can contain nonsecret assets. Environmental files and recognized assignment formats still undergo structural validation. Private-material and plaintext checks are guardrails, **not** a general secret detector. EnvX and the consuming application must decrypt, authenticate and validate the effective configuration. Dotlocker never performs those operations.
- Use HTTPS; the SDK permits HTTP on loopback for isolated development. No URL credentials, query credentials or redirect forwarding. The server never needs private EnvX keys. Treat metadata as sensitive too.

## Access

Read and write are independent. A scope starts with the exact organization. `*` matches one segment and `**` matches one or more trailing segments, only at the end. No partial globs or expansions. `acme/api/preview/**:read` can cover a manifest; `acme/api/preview/.env:read` can read that file but does not authorize a subtree. Resource `admin` grants both verbs at that level, not organization administration. A new grant at the same level replaces the previous grant. Session markers (`<org>/_session`) cannot be issued as product-key scopes.

### App-scoped humans

Production (`NODE_ENV=production`), Sandblocks selectors, a configured Keyname issuer or Tenancy settings select scoped operation. No shadow/off fallback. `POST /v1/auth/keyname/session` verifies current Keyname user proof via `https://api.keyname.dev/v1/token/verify`. It requires a nonexpired, nonrevoked user, a verified local account **already bound** to the immutable subject, and an intersection of accessible organizations. It does not create an account, discover ownership by email, adopt a sole account or assign legacy organizations. Session lifetime is at most 12 hours and bounded by proof expiry.

Protected requests require the matching local session cookie **and** fresh verified bearer proof. Logout can revoke the local session during an authority outage. Human operations use only `https://tenancy.keyname.dev/v2`, the server-pinned application `dotlocker` and a private, dedicated `TENANCY_APPLICATION_TOKEN` alongside verified proof. App-scoped active membership, reviewed organization and project mappings, project ownership, positive unexpired authorization decisions and local grants must agree. Caller-provided app/actor identifiers and Origin are not authority. Missing bindings or unavailable verification fail closed. Production registration, supported response shapes, audience semantics and dedicated credentials still require owner verification.

Scoped humans may inspect and revoke their own matching sessions, not create standalone keys or mirror organizations, users or grants. For an existing readable runtime, `GET /v1/runtimes/<org>/<repo>/<runtime>/access` explains write eligibility. `POST .../access-requests` accepts only `{ "hours": 1 }`, `4` or `24` hours when Tenancy permits write but local access is missing. HTTP 202 records an audit notice with `granted: false`. There is no automatic grant or expiring entitlement.

### Machines

`tnk_` project keys use a separate online verifier at `https://tenancy.keyname.dev/v1/service/dotlocker/keys/verify` with the dedicated private `TENANCY_DOTLOCKER_SERVICE_TOKEN`. No app credential or global service-token substitution. Check service, project owner, expiry, revocation, operation grants, one matching key policy and local resource scopes. `GET /v1/control/access` describes required grants and policy coverage, not blanket access to every path.

Metadata, resolve, head and history require `dotlocker:metadata:read`; downloading bytes requires `dotlocker:secrets:read`. A read-only deployment needs both and a runtime read subtree. Machine PUT/DELETE require `dotlocker:files:write`/`dotlocker:files:delete`, matching write scope, `X-Dotlocker-Confirm: change` and an uncommitted runtime. No explicit draft view, publication, share management, user administration or grant changes. A deployment reader is not a publisher.

### Standalone compatibility

Only an installation without scoped authority accepts standalone `plt_` credentials. Local secrets are hashed using scrypt and compared in constant time. Local user keys require both token scopes and current resource grants. Standalone login is disabled unless legacy auth is explicitly enabled; trusted headers also require the separate trust flag and a trusted, sanitizing proxy. Neither path enables scoped access. A limited key is not an admin session.

For standalone HTTP key issuance and edits check full grant coverage by the actor and applicable owner. Writes not pinned to one repository **and** runtime require literal `confirmBroadWrite: true` (operator CLI: `--confirm-broad-write`). Confirm organization-admin and write-capable repository grants too. Passwords use private bindings, not argv. Operator `token create` needs `DOTLOCKER_TOKEN_FD=3`; legacy client `login` needs `DOTLOCKER_LOGIN_FD=3`. The parent must open a private descriptor 3 distinct from stdout and stderr, e.g. a private pipe or a new, empty, single-link, owner-only file. The binding alone does not open it. Plaintext is not printed to the console. HTTP issuance returns it once to the authorized caller.

## REST and versioning

| Route | Semantics |
| --- | --- |
| `GET /v1/health` | Anonymous liveness. `releaseSnapshot` is a configured hint only. |
| `GET /v1/ready` | Anonymous metadata/schema and object readiness, returning `{ "ok": true }` or a redacted 503. Not write access or candidate verification. |
| `GET /v1/me`, `POST /v1/auth/switch-org`, `POST /v1/auth/logout` | Current identity and visible grants, authorized session scope change and local sign-out. |
| `/v1/tokens`, `/v1/tokens/<id>` | Session inventory/revocation. Standalone sessions can also issue and edit eligible user keys. |
| `/v1/users`, `/v1/orgs`, `/v1/grants/*` | Standalone provisioning under applicable session/admin checks. Reading organization grants requires admin authority. |
| `GET /v1/files-meta/<org>[/<repo>[/<runtime>]]`, `GET /v1/resolve/<org>/<repo>[/<runtime>]` | Authorized metadata and path listing. Resolution is not a deployment manifest. |
| `GET /v1/files/<path>` | Authorized bytes for the selected revision. No decryption. |
| `PUT`, `DELETE /v1/files/<path>` | Write or tombstone a **draft**, never publish. Use octet-stream for PUT. Guard changes with a quoted SHA-256 `If-Match`, or creation with `If-None-Match: *`. |
| `POST`, `DELETE /v1/public-files`, `GET /public/<id>` | Creation needs read and write on an eligible unversioned asset. Links bind the digest. No managed, encrypted, environment, hidden or published assets. Revocation needs write. |
| `GET /v1/runtimes/<org>` | Authorized runtime inventory, including empty published trees. |
| `GET /v1/audit/<org>`, `GET /v1/operations/storage`, `/v1/webhooks` | Organization-admin diagnostics and endpoint management. Storage path comparisons are not cryptographic object verification. |

Read selectors: `view=draft` is editable state; `view=published` excludes unversioned material; `version=<64-character lowercase hash>` selects a snapshot in the exact namespace. Never combine draft and version. Default file reads use the head where present and retain legacy unversioned reads otherwise. A missing or corrupt published object must never fall back to a mutable path.

Under `/v1/runtimes/<org>/<repo>/<runtime>`:

1. `GET /head` and `GET /versions` require complete read access. Each version has namespace, `hash`, `shortHash`, `treeHash`, `parentHash`, creation metadata, files and optional `restoredFrom`. The 12-character short hash is for display; clients resolve unique 4–64 character hex references against authorized history. Missing and ambiguous references fail.
2. `GET /write-policy` reports managed selection to a writer. `PUT /objects/<sha256>` stages hash-checked octet-stream bytes for this namespace and uploader without changing the head. A global blob digest alone does not authorize a reference.
3. `POST /versions` requires `files: [{path, sha256, size}]` and `expectedParentHash` (explicit `null` for initial publication). `source` defaults to `upload`. A `draft` publication must match reviewed drafts. `restore` requires `restoredFrom` and the exact authorized historical tree. Do not discard other pending edits. Recheck the parent, draft and applicable deadlines under the writer lock. HTTP 409 requires review, not blind retry.
4. The tree digest is SHA-256 over path-sorted entries `path NUL sha256 NUL decimal-size LF`. New version hashes use `runtime-version-v2 NUL namespace NUL treeHash NUL parent-or-empty`. This separates version identity from reusable content identity. Preserve existing references. A changed tree appends (201); identical content at the current head is a no-op (200). Restoring a different tree appends a new head and preserves rollback provenance. No deployment route changes.
5. A committed response can have `projection: pending`. Recover the mutable path cache using `POST /projection` with `{hash}` for the still-current head. Do not publish again to repair it.

## Protected publication and release evidence

`DOTLOCKER_RELEASE_POLICY` is an operator-owned JSON array of `{org, repo, runtime, approvals}`. Unlisted namespaces have ordinary publication checks; an empty approvals list freezes a listed namespace. Invalid or duplicate namespace policy fails startup. Every approval binds `publisher: {kind: "subject" | "local-token", id}`, `expiresAt` (Unix ms), `treeHash`, `expectedParentHash`, `source` and, for a restore only, `restoredFrom`. Use record IDs, never bearer values. These checks supplement authorization, not replace it. There is no HTTP self-approval.

Authorized history exposes protection status and sanitized `evidence`. A server embedding can inject a `ReleaseEvidenceReader`; it must authenticate its sources independently. By default `serve` has no collector. Its optional `DOTLOCKER_RELEASE_EVIDENCE` setting binds exact namespaces to private files and separate Ed25519 public keys for prepared and running records. Signatures authenticate observer assertions, not freshness, publication or process integrity. A preparation record contains `org`, `repo`, `runtime`, `version`, `.env` digest `sha256`, `revision`, `candidate` and `preparedAt`. Running evidence adds `loadedAt` and `observedAt`. Require the same namespace, actual single-file immutable manifest and coherent timestamps. Missing, malformed, future or unavailable evidence is unknown. A last observation older than five minutes is stale. A fresh mismatch is drift; a fresh match is current. A newer published head alone is **not** drift. These schemas cannot authenticate the observer.

## Setup and diagnostics

`setup <integration>` and the integration catalog use the same metadata-only lookup and planner. Deployment previews require a nonempty snapshot, enumerate read grants and pin an exact version. `managedLayout: single-env` describes filenames, not authenticated ciphertext. MCP setup requests only metadata read and does not generate a pull. Previews do not issue keys, configure jobs or deploy. `doctor --inspect-prepared` is an opt-in local managed-file check, not an MCP operation. Inspect `schema.state`: `missing`, `policy-failed`, `missing-required` or `matches`. It reports missing configured names and counts additional names without printing values. This does not replace checking the prepared receipt, decryption or running evidence.

Admin storage diagnostics compare paths in published heads and unversioned file metadata with the path cache, not pending changes on versioned runtimes. Reported paths must belong to the current organization. Neither an empty report nor a healthy service proves object integrity.

## Client and persistence boundaries

Managed selections require an explicit repository map with unique runtime names. Sandblocks selectors and explicit Dotlocker and EnvX selections must agree; no `NODE_ENV` fallback or local credential-file discovery in managed mode. A missing explicit `--config` is an error. `plan` is read-only. `push --expected-version` checks the reviewed parent; use `empty` only initially. Managed push requires it. Pin `pull --version` for deployment.

Prepare privately on the target filesystem. A managed activation replaces `<targetDir>/<runtime>/.env` by rename and records metadata in `<targetDir>/.dotlocker-receipts/<runtime>.json`. Serialize preparations. The file and receipt are not one atomic filesystem transaction: recheck them before start, and repeat pinned preparation after an interrupted mismatch. Unmanaged `pull` and `sync` use `locker-details.json`, preserve unrelated files and retire unchanged outputs owned by the matching prior receipt. `stage` is offline. `exec` passes an allowlisted environment, not transport credentials. EnvX selection, value validation and running evidence are separate consumer responsibilities.

SQLite v6 uses `<data>/pluto.db`. Only a new standalone SQLite database can initialize on service start; existing schemas must be upgraded explicitly. Sandblocks development, preview and production each require dedicated PostgreSQL and S3-compatible storage. PostgreSQL is a single metadata authority, not an addition to a local identity database. Filesystem and S3-compatible adapters store mutable projections and content-addressed blobs. Built-in HTTP writes use database transactions for audit and matching outbox rows, not distributed transactions with objects or identity authorities. Injected legacy adapters do not guarantee atomic audit. A separate worker sends signed webhooks at least once. Deduplicate delivery IDs. Retention preview is read-only and protects all history. No automated production migration, garbage collection, signing of snapshots or traffic promotion is implied.
