# Migrating from Pluto to Dotlocker

A client rename is not a schema upgrade, a transfer between storage backends, or permission to adopt legacy identities. Preserve existing data, references and deployment evidence. Review each transition independently against disposable copies. No production migration is authorized by this guide.

## Client compatibility

| Legacy | Current |
| --- | --- |
| `@multiterm/pluto`, `@multiterm/pluto-mcp` | `@dotlocker/dotlocker`, `@dotlocker/mcp` |
| `pluto`, `pluto-mcp` | `dotlocker`, `dotlocker-mcp` (old binary aliases retained) |
| `pluto.config.*`, `.pluto.json` | `dotlocker.config.*`, `.locker.json` |
| `.pluto.local.json`, file-form `.pluto` | Standalone `.locker.local.json` or a private binding. Managed clients do not discover local credentials. |
| `.pluto/` | `.locker/` target by default; do not bulk-move a legacy directory containing private material. |
| Legacy client `PLUTO_*` selectors | Prefer `DOTLOCKER_*`. Do not assume every old server toggle is supported. |

Inventory selectors and approved origins first. Review executable config before allowing a credential. Keep private keys outside all transfer roots. Create a **new** clean target and verify a pinned publication, rather than relying on a previous `pluto-details.json` or `dotlocker-details.json`. Current unmanaged receipts are `locker-details.json`; managed receipts are outside each runtime directory under `.dotlocker-receipts/`. `stage` is offline, not a published receipt. Rehearse rollback to the previous verified client and isolated target.

Do not rename remote namespaces, regenerate history, derive a new parent from a short hash alone, or assume older credentials can publish. Old version hashes remain readable in their original namespace. New versions include namespace and parent identity. Review client behavior for conditional draft writes, explicit `expectedParentHash` (including null), non-cascading activation, independent read/write grants, protected publications and conflict handling. Machine keys cannot publish to a committed runtime.

## Identity and storage cutover prerequisites

1. The identity and product owners must review immutable Keyname subjects, verified accounts, organization ownership, project bindings and effective grants **in Dotlocker's application namespace**. An email, existing unscoped record, legacy subject containing an email or sole account is not evidence of ownership. No compatibility helper links identities or copies memberships. Verify production Tenancy support, private app/service credential separation, deny cases and incompatible legacy runtimes before rollout.
2. The database owner must preserve a consistent metadata and object backup, stop competing writers and deliveries for a reviewed cutover, and rehearse a restore into an isolated target. Review the [SQLite v6 and PostgreSQL schema contract](../packages/libs/server/src/db/README.md). Startup is not an upgrade mechanism. A service account is not a migration account.
3. Neither historical script is a complete transfer. `scripts/workflow/migrate-sqlite-to-postgres.ts` can skip absent source tables and checks only part of the target for existing rows. It omits share bindings, active upload rights, restore references and delivery lease/destination/retry state. `scripts/workflow/migrate-object-storage.mjs` walks a legacy file tree, can replace target heads and ignore version conflicts, and does not transfer the full identity or operations authority. **Do not run either as a v6 upgrade or verification.** Archive bootstrap is refused by managed startup.
4. A separately designed transfer must reject unknown or missing relationships and target conflicts before mutation. Check schema and constraints, canonical namespace ownership, all hashes and object bytes, heads, parents, restore provenance, draft tombstones, scoped uploads, public-link digests, users, grants, service policy, token revocation/expiry, audit sequencing, endpoint secrets and outbox state. Quarantine legacy rows without destination proof and never assign them a new destination. Do not expose values in parity reports.
5. Compare counts, references, authorization denials and verified reads after restart. Restore the consistent prior application/database/object set in isolation on failure. Reconcile intervening writes before switching; never drop columns, overwrite newer heads, resurrect revoked credentials or replay pending callbacks as a test. Retain backups and ownership evidence until separately approved retirement.

See [operations](OPERATIONS.md), [deployment holds](SANDBLOCKS-DEPLOYMENT.md) and [isolated checks](workspace-lifecycle.md). A passing local SQLite fixture is not a PostgreSQL/S3 or live cutover result.
