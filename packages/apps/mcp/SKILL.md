---
name: dotlocker
summary: Inspect Dotlocker runtime metadata through a read-only stdio server.
---

# Dotlocker MCP

The host launches `dotlocker-mcp` (legacy alias `pluto-mcp`) in a **trusted** workspace. This is stdio, not an HTTP endpoint. Reserve stdout for protocol messages. Supply the credential via the host's private `DOTLOCKER_TOKEN` binding, not argv, tool arguments or committed JSON. For example, after configuring the host's environment and working directory:

```json
{ "mcpServers": { "dotlocker": { "command": "dotlocker-mcp" } } }
```

The host may pin `DOTLOCKER_MCP_CONFIG` to a reviewed file. JS/TS configuration executes code. Optional `cwd` and `config` arguments must match the host selection. Optional `runtime` must agree with managed selectors and the repository mapping. Use metadata-only read access for one project/runtime; no publishing or secret-download permission is necessary.

| Tool | Returns |
| --- | --- |
| `pluto_doctor` | Local selection, target checks, missing binding names and required count. No network request. |
| `pluto_status` | Local configured namespace and server origin; requires client settings but is not a remote access check. |
| `pluto_runtime_files` | Authorized paths only, not file data or a deployment manifest. |
| `pluto_health` | Process liveness and authorized head metadata, not storage readiness or activation. |
| `pluto_history` | Version summaries, parent and restore links. |
| `pluto_diff` | Path differences between required `from` and `to` version references. |
| `pluto_drift` | Latest, prepared and running metadata with current, drifted, stale or unknown state. |

A tool error or missing evidence is not evidence of authorization, absence or drift. Do not retry denials with a broader credential. Keep metadata private. No content retrieval, pull, sync, mutation, grant management, release or deployment tools exist.
