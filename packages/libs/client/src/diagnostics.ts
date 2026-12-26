import {
  ConfigError,
  deploymentState,
  diffManifests,
  encryptedNames,
  integrationSetup,
  readOnlyDeployment,
  resolveVersion,
  runtimePrefix,
  validatePayload,
  type Integration,
} from "@dotlocker/shared";
import { listLocalFiles, localBytes, runtimeTarget } from "./activation.js";
import type { ResolvedClient, ResolvedFramework } from "./config.js";
import { PlutoClient, safeServer } from "./http.js";
import { verifyManifest } from "./transfer.js";

/** Safe for CLI and stdio: never spread the resolved client, upstream payload or actor. */
export function diagnoseRuntime(r: ResolvedFramework) {
  if (r.server) safeServer(r.server);
  runtimeTarget(r);
  return {
    namespace: runtimePrefix(r),
    managed: !!r.managed,
    missingBindings: [
      ...(!r.server ? ["DOTLOCKER_SERVER"] : []),
      ...(!r.token ? ["DOTLOCKER_TOKEN"] : []),
    ],
    requiredCount: r.required?.length ?? 0,
    envx: "not-verified",
    rune: "not-verified",
  };
}
/** Opt-in local inspection. It does not verify a receipt or decrypt any values.
 * Never echo names parsed from untrusted bytes, even on policy failure. */
export function inspectPreparedSchema(r: ResolvedFramework) {
  if (!r.managed) throw new ConfigError("PLUTO_CONFIG_INVALID", "Select a managed runtime");
  const target = runtimeTarget(r);
  try {
    if (!listLocalFiles(target, "managed").length) return { state: "missing" } as const;
    const body = localBytes(target, ".env");
    validatePayload(".env", body, true);
    const names = new Set(encryptedNames(body.toString("utf8")));
    const required = new Set(r.required);
    const missing = [...required].filter((name) => !names.has(name)).sort();
    return {
      state: missing.length ? "missing-required" : "matches",
      missing,
      additionalCount: [...names].filter((name) => !required.has(name)).length,
    } as const;
  } catch {
    return { state: "policy-failed" } as const;
  }
}

export async function runtimeSetup(r: ResolvedClient, integration: Integration) {
  const head = await new PlutoClient(r).runtimeHead(r.org, r.repo, r.runtime);
  if (head) verifyManifest(r, head);
  return integrationSetup(r, integration, head?.files.length ? head.hash : null, head?.files);
}

export async function runtimeStatus(r: ResolvedClient) {
  const client = new PlutoClient(r);
  const head = await client.runtimeHead(r.org, r.repo, r.runtime);
  if (head) verifyManifest(r, head);
  const health = await client.health();
  return {
    namespace: runtimePrefix(r),
    managed: !!r.managed,
    healthy: health.ok === true,
    head: head?.hash ?? null,
    credential: "configured",
    access: { manifest: "authorized", publish: "unknown" },
    deployment: head?.files.length ? readOnlyDeployment(r, head.hash) : null,
  };
}
async function verifiedHistory(r: ResolvedClient) {
  const history = await new PlutoClient(r).runtimeHistory(r.org, r.repo, r.runtime);
  for (const version of history.versions) verifyManifest(r, version);
  return history;
}
export async function versionSummaries(r: ResolvedClient) {
  const { versions } = await verifiedHistory(r);
  return versions.map((v) => ({
    hash: v.hash,
    parentHash: v.parentHash,
    createdAt: v.createdAt,
    count: v.files.length,
    restoredFrom: v.restoredFrom ?? null,
  }));
}
export async function compareReleases(r: ResolvedClient, fromRef: string, toRef: string) {
  const { versions } = await verifiedHistory(r);
  const from = resolveVersion(versions, fromRef),
    to = resolveVersion(versions, toRef);
  return { from: from.hash, to: to.hash, ...diffManifests(from.files, to.files) };
}
export async function runtimeDrift(r: ResolvedClient) {
  const history = await verifiedHistory(r);
  const { prepared, running } = history.evidence;
  return {
    namespace: runtimePrefix(r),
    latest: history.versions[0]?.hash ?? null,
    protected: history.protected,
    state: deploymentState(prepared, running),
    prepared,
    running,
  };
}
