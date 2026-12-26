# @dotlocker/dotlocker

The full CLI, Fastify service and TypeScript SDK for versioned runtime configuration. The `pluto` binary is a compatibility alias. Client code can import `@dotlocker/dotlocker/client`; operators can import `@dotlocker/dotlocker/server`. This guide describes the accompanying artifact, not proof of a deployed version. See [SPEC.md](./SPEC.md) and [SKILL.md](./SKILL.md).

## Consumer setup

Install a reviewed version with `pnpm add -D @dotlocker/dotlocker`. In a trusted workspace, preview a configuration without creating files:

```sh
pnpm exec dotlocker init --profile sandblocks --org acme --repo portal \
  --server https://locker.example.invalid --dry-run --json
```

Replace the placeholder origin with the approved service before writing configuration or binding credentials. Repeat without `--dry-run` to create `config/dotlocker.config.ts` and `config/dotlocker-runtime.json`. Choose unique mapping values for the repository, for example:

```ts
import { defineConfig } from "@dotlocker/dotlocker/client";

export default defineConfig({
  profile: "sandblocks",
  server: "https://locker.example.invalid",
  org: "acme",
  repo: "portal",
  targetDir: ".locker",
  runtimeMap: { development: "dev", preview: "preview", production: "prod" },
  required: ["EXAMPLE"],
});
```

Use `SANDBLOCKS_RUNTIME=preview` or an agreeing explicit selection. With the managed profile, `NODE_ENV` does not choose the runtime. Keep private credentials out of config and command arguments. Use a private `DOTLOCKER_TOKEN` binding only during authorized transport. Do not expose it to installers, builds or application startup. Never transfer `.env.keys`, private credentials or plaintext application secrets.

| Command | Contract |
| --- | --- |
| `doctor --json` | Local selection, target and missing binding names. Add `--inspect-prepared` to inspect the managed `.env` offline. Read `schema.state` (`missing`, `policy-failed`, `missing-required` or `matches`), missing configured names and additional-name count. Exit 0 means the report ran, not that a file passed or decrypted. |
| `setup <integration> --json` | Read-only review of the authorized head, permissions, commands and a nonsecret preview. Choose `sandblocks`, `envx`, `rune`, `github-actions`, `docker`, `kubernetes` or `mcp`. MCP needs metadata only. Do not use a non-`.env` snapshot for managed startup. |
| `status --json`, `capabilities --json` | Authorized published head, liveness and read-only preparation requirements. Publication is not inferred. |
| `plan [dir] --json` | Read-only local policy check and manifest comparison. Review `treeHash` and `expectedVersion`. |
| `push [dir] --expected-version <parent>` | Stage and publish; use `empty` for first publication. Managed pushes require the reviewed parent. Not available to Tenancy project keys. |
| `versions`, `diff <from> <to>`, `drift` | History, changed paths and prepared/running evidence. Unknown is not a successful activation. |
| `pull --version <ref>` | Resolve an exact or unique reference, validate all bytes, then activate. Use a reviewed full hash for deployments. |
| `sync` | Managed: pull only the selected head. Unmanaged: prepare readable published runtimes in runtime subdirectories, requiring their manifests. |
| `stage [dir]` | Validate local inputs and stage offline. Not evidence of a published version. |
| `exec --version <ref> -- <program> [args...]` | Pull before starting a child with an allowlisted environment. No automatic decryption or transport credential forwarding. |
| `rollback <ref> --expected-version <parent>` | Restore a reviewed historical tree against the current parent, never move routes or delete history. |

Managed source example: `input/.env.preview` or `input/preview/.env`, never both. Use already encrypted assignments. Managed activation writes `<targetDir>/<runtime>/.env` and `<targetDir>/.dotlocker-receipts/<runtime>.json`. Check `preparedRuntime(config, reviewedHash)` at start. Give EnvX only the exact file and a separate private key source; disable cascading and overrides, reject missing or undecrypted values, and validate the application before reporting it running.

`--config` must point to an existing file. `--server`, `--org`, `--repo`, `--runtime` and `--target-dir` select nonsecret fields. JSON command failures go to stderr: exit 2 for configuration/invalid input, 3 for authentication or authorization, 4 for conflict, 1 for other failures. `exec` propagates the child's exit status. Treat paths, variable names and diagnostics as private metadata.

## Operators

`dotlocker serve` starts HTTP and the dashboard. For a fresh, isolated local instance use an empty private `DOTLOCKER_DATA_DIR`, no database or S3 bindings and loopback only. Back up and review existing schemas separately. SQLite provisioning commands (`org`, `user`, `grant`, `service`, `token`) are not PostgreSQL migrations or app-scoped access management.

- Scoped humans need a verified prebound Keyname subject, a local session, current proof and app-scoped Tenancy authorization. Project credentials require independent online verification, project mapping and operation/path grants. No implicit email or first-user linking.
- For standalone issuance only, the parent must privately open descriptor 3 and set `DOTLOCKER_TOKEN_FD=3` for `token create`. `login` requires the separately enabled legacy flow, a private `DOTLOCKER_PASSWORD` binding and `DOTLOCKER_LOGIN_FD=3`. Never redirect descriptor 3 to the terminal or standard output/error. `user create` also reads the private password binding. Confirm broad grants or write scopes with `--confirm-broad-write` only after review.
- `serve` can verify independent signed preparation and process observations via `DOTLOCKER_RELEASE_EVIDENCE`. No collector is configured by default. Only public observer keys belong in the verification policy.
- `webhook-worker` sends pending events; do not start it as a check. `retention-preview` is an aggregate read-only inventory. `/v1/health` and `/v1/ready` do not prove authorization or activation.

[Operations and migration documentation](https://github.com/multiterm/dotlocker/tree/develop/docs) · MIT
