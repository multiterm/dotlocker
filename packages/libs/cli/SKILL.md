---
name: dotlocker
summary: Review versioned runtime configuration without exposing credentials or application values.
---

# Dotlocker operator and consumer workflow

1. Inspect the trusted workspace, effective hooks, config and repository runtime mapping. JavaScript config executes code. `dotlocker init --profile sandblocks --dry-run` previews setup with a selected server, organization and repository. `dotlocker doctor --json` checks selection and missing bindings locally.
2. Obtain explicit authority before network access or changes. Use only the narrowest private binding. Never put credentials in argv, config, receipts, logs, images or browser code. Never send private keys or plaintext application secrets to Dotlocker.
3. For authorized inspection, use `setup <integration> --json`, `status --json`, `versions`, `diff <from> <to>` and `drift`. Setup previews required permissions without issuing credentials or changing configuration. Health, a configured hash and a prepared file do not prove activation. Missing evidence is unknown. An access notice grants nothing.
4. For a separately authorized deployment, use `pull --version <reviewed-full-hash>` with an exact runtime and read-only access. Use `doctor --inspect-prepared --json` for local policy and name checks. Read `schema.state` and independently verify the managed receipt and `.env` digest before start. Run EnvX separately with private key material, one explicit file, no cascade and no transport credential. Avoid target-clearing wrappers. Do not substitute `sync` for a pinned deployment.
5. Publication requires separate write authority. Review `plan [dir] --json`, parent and tree; use `push [dir] --expected-version <parent>` (`empty` only for an initial publication). A restore uses `rollback <ref> --expected-version <parent>`. Stop on conflict, denial, policy mismatch or missing approval. Never broaden access, self-approve, change routes or retry a denied operation to get a pass.

## MCP

Launch `dotlocker-mcp` via stdio in a host-selected trusted workspace. Inject `DOTLOCKER_TOKEN` privately. An optional host binding `DOTLOCKER_MCP_CONFIG` fixes the config. Tools cannot redirect credentials to a different directory or config. Use `pluto_doctor`, `pluto_status`, `pluto_runtime_files`, `pluto_health`, `pluto_history`, `pluto_diff` and `pluto_drift` for metadata only. No tool returns file contents, pulls, writes, administers permissions or deploys.
