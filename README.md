# dot.locker

[![CI](https://img.shields.io/github/actions/workflow/status/multiterm/dotlocker/ci.yml?branch=develop&label=CI)](https://github.com/multiterm/dotlocker/actions)
[![npm](https://img.shields.io/npm/v/@dotlocker/dotlocker?label=%40dotlocker%2Fdotlocker)](https://www.npmjs.com/package/@dotlocker/dotlocker)
[![npm downloads](https://img.shields.io/npm/dm/@dotlocker/dotlocker)](https://www.npmjs.com/package/@dotlocker/dotlocker)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Dotlocker stores encrypted runtime configuration and publishes immutable snapshots under `<org>/<repo>/<runtime>`. A draft edit, publication, preparation on disk and activation by an application are four different events. **Dotlocker never needs your EnvX private key or plaintext application secrets.**

This describes the **working tree**, not a published release or an accepted deployment. See [verification instructions](docs/workspace-lifecycle.md), the [roadmap](docs/PRODUCT_ROADMAP.md) and [migration notes](docs/MIGRATING-FROM-PLUTO.md).

## Choose a client

| Surface | Role |
| --- | --- |
| [@dotlocker/dotlocker](packages/libs/cli/README.md) | Full `dotlocker` binary, legacy `pluto` alias, embedded dashboard and SDK subpaths `/client` and `/server` |
| [@dotlocker/client](packages/libs/client/) | Lightweight client and `dotlocker` binary; private workspace package tested as a tarball, not a promise of registry availability |
| [@dotlocker/mcp](packages/apps/mcp/SKILL.md) | Read-only, host-launched stdio metadata tools, not a hosted service |
| [Web UI](packages/apps/webui/) · [Site](packages/apps/site/) | Administration dashboard and separate public site |

Use a reviewed version of the full package (`pnpm add -D @dotlocker/dotlocker`) or a qualified client artifact, not both binaries on the same path. The [specification](docs/SPEC.md) describes the REST contract. See also [package layout](docs/package-layout.md), [examples](examples/) and the [agent workflow](docs/SKILL.md).

## Prepare a consumer

Start in a trusted, empty consumer workspace. Review the generated files before writing them. The example origin is a placeholder; never send a credential to it.

```sh
pnpm exec dotlocker init --profile sandblocks --server https://locker.example.invalid \
  --org acme --repo portal --dry-run --json
```

With your reviewed origin, repeat without `--dry-run`. Edit `config/dotlocker.config.ts` to map each deployment selector to one repository runtime and list required **names**, not values. `config/dotlocker-runtime.json` describes preparation and startup. Keep `.locker/`, local credentials, private keys and deployment state out of Git, images and build caches. JavaScript/TypeScript config executes code; inspect the checkout before supplying bindings.

```sh
SANDBLOCKS_RUNTIME=preview pnpm exec dotlocker doctor --json
# Only against an authorized service, with DOTLOCKER_TOKEN bound privately:
SANDBLOCKS_RUNTIME=preview pnpm exec dotlocker status --json
SANDBLOCKS_RUNTIME=preview pnpm exec dotlocker pull --version "$REVIEWED_VERSION"
```

`doctor` checks local selection and binding presence. After preparation, `doctor --inspect-prepared --json` reports the managed file's structural policy and missing required names without decrypting; inspect `schema.state`, not just exit status. `status` checks the head and liveness, not publication rights or process activation. Use an approved full hash for deployment. The managed client verifies the manifest, size, digest, ciphertext structure and required names before activating `.locker/preview/.env`. The receipt is beside the runtime directory in `.locker/.dotlocker-receipts/preview.json`. Never use a target-clearing wrapper on this directory.

Start separately, **without** the retrieval credential. Verify `preparedRuntime` against the reviewed version; let EnvX decrypt that exact file with cascading and overrides disabled, then validate the application's effective values. A file, receipt, configured hash or HTTP 200 is not running evidence. See the [Sandblocks and EnvX contract](docs/SANDBLOCKS-DEPLOYMENT.md).

For authorized setup, `dotlocker setup <integration> --json` and **Settings → Integrations** share read-only previews for `sandblocks`, `envx`, `rune`, `github-actions`, `docker`, `kubernetes` and `mcp`. Review the pinned command and layout, not just the latest version. MCP needs only metadata read access. No preview provisions an integration or grants permission.

## Review and publish

- Store only encrypted configuration. A managed snapshot has one nonempty `.env`; the server operator must independently configure `DOTLOCKER_MANAGED_RUNTIMES`. Structural checks do not authenticate ciphertext or detect every possible secret in an arbitrary asset.
- With a **publication-capable** principal, `plan <dir> --json` compares the selected local inputs with the published manifest and reports `treeHash` and `expectedVersion`. Review both. `push <dir> --expected-version <parent>` stages objects and publishes against that parent (`empty` for a first version). Re-plan after any change; the parent alone does not pin local bytes. A protected namespace also requires an exact [operator approval](docs/OPERATIONS.md#protected-publication).
- `versions`, `diff <from> <to>` and `drift` inspect history and observations without downloading application values. `rollback <ref> --expected-version <parent>` restores by publication, not by editing history or routing traffic. A stale parent or unreconciled draft conflicts. Identical content at the current head is a no-op.
- The dashboard separates draft edits from reviewed publication and shows the latest, prepared and observed versions. Missing authenticated evidence is **unknown**. `dotlocker serve` can [verify independently signed observations](docs/SANDBLOCKS-DEPLOYMENT.md#optional-signed-file-reader); it does not provide the external collector.

## Access boundaries

| Principal | What it can do |
| --- | --- |
| Scoped human | Sign in via Keyname with a previously verified, bound immutable subject. Each protected request requires the local session and current proof. Dotlocker intersects app-scoped Tenancy membership, project and authorization with local grants. An access request is a review notice, never a grant. |
| Tenancy project key | Requires online service verification, exact owner/project binding, operation grants and local scopes. A deployment reader needs `dotlocker:metadata:read`, `dotlocker:secrets:read` and read access to `<org>/<repo>/<runtime>/**`. It cannot publish, administer access or manage shares. |
| Standalone local principal | Only for installations without scoped authority. User keys are capped by current grants. Standalone password or trusted-header sign-in is disabled by default. Local product keys cannot substitute for scoped sessions or project keys. |

Read and write are independent. A literal file grant is not manifest access. Production, Sandblocks and authority-configured installations enforce the scoped boundary. No first-user bootstrap, email adoption, grant copying or fallback Tenancy authority. Production application registration, credentials, protocol and ownership require separate verification. See [operations](docs/OPERATIONS.md) for private descriptor issuance, broad-write confirmation, audit, webhooks and retention.

## Run an isolated service

```sh
data_dir="$(mktemp -d)" || exit 1
env -i PATH="$PATH" HOME="$data_dir" DOTLOCKER_DATA_DIR="$data_dir" \
  dotlocker serve --host 127.0.0.1 --port 3000
```

This creates an empty local SQLite/filesystem service, not a provisioned account. `/v1/health` is liveness; `/v1/ready` checks storage. Serve behind TLS outside loopback. Existing databases require [schema and recovery review](packages/libs/server/src/db/README.md). A configured PostgreSQL authority does not use shadow SQLite. The API queues events; only the separate worker delivers them. Retention preview never deletes data.

## Local verification and support

Use the [workspace checks](docs/workspace-lifecycle.md) with isolated fixtures. Inspect effective hooks and [development sync](docs/SANDBLOCKS-DEPLOYMENT.md#development-workspace-recovery) before editing. No test requires a live configuration transfer, release or deployment. For issues, use [GitHub](https://github.com/multiterm/dotlocker/issues); report vulnerabilities privately. Never attach credentials, file bytes, private keys, cookies or signing material. [MIT License](LICENSE).
