import { z } from "zod";
import {
  assertNamespace,
  digestSchema,
  historySchema,
  parseContract,
  runtimeScopeSchema,
} from "./contracts.js";
import { runtimePrefix, type RuntimeScope, type RuntimeVersion } from "./manifest.js";

/** Metadata only. These schemas validate shape, not the identity of the reporter.
 * Obtain running evidence from the authenticated candidate, never a build variable. */
export const preparationSchema = z.strictObject({
  ...runtimeScopeSchema.shape,
  version: digestSchema,
  sha256: digestSchema,
  revision: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  candidate: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
  preparedAt: z.int().positive(),
});
export const runningSchema = preparationSchema
  .extend({
    loadedAt: z.int().positive(),
    observedAt: z.int().positive(),
  })
  .refine((r) => r.loadedAt >= r.preparedAt && r.observedAt >= r.loadedAt);
export type Preparation = z.infer<typeof preparationSchema>;
export type RunningEvidence = z.infer<typeof runningSchema>;
export type DeploymentState = "current" | "drifted" | "stale" | "unknown";
export const observationFreshnessMs = 300_000;

/** The desired candidate, a new head, and a running instance can all differ. */
export function deploymentState(
  prepared: unknown,
  running: unknown,
  now = Date.now(),
  freshnessMs = observationFreshnessMs,
): DeploymentState {
  const planned = preparationSchema.safeParse(prepared);
  const actual = runningSchema.safeParse(running);
  if (
    !planned.success ||
    !actual.success ||
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(freshnessMs) ||
    freshnessMs <= 0
  )
    return "unknown";
  const p = planned.data,
    r = actual.data;
  if (runtimePrefix(p) !== runtimePrefix(r) || p.preparedAt > now || r.observedAt > now)
    return "unknown";
  if (now - r.observedAt > freshnessMs) return "stale";
  return p.version === r.version &&
    p.sha256 === r.sha256 &&
    p.candidate === r.candidate &&
    p.revision === r.revision &&
    p.preparedAt === r.preparedAt
    ? "current"
    : "drifted";
}

const observations = z.object({
  prepared: z.unknown().optional(),
  running: z.unknown().optional(),
});
/** A trusted collector still has to identify an actual, authorized .env snapshot.
 * Never return extra fields, future observations, or evidence from another runtime. */
export function observedRelease(
  scope: RuntimeScope,
  versions: readonly RuntimeVersion[],
  raw: unknown,
  now = Date.now(),
) {
  const pair = observations.safeParse(raw).data;
  const prepared = preparationSchema.safeParse(pair?.prepared).data;
  const running = runningSchema.safeParse(pair?.running).data;
  const matches = (receipt: Preparation) => {
    if (runtimePrefix(receipt) !== runtimePrefix(scope) || receipt.preparedAt > now) return false;
    const version = versions.find((v) => v.hash === receipt.version);
    return (
      version &&
      runtimePrefix(version) === runtimePrefix(scope) &&
      version.createdAt <= receipt.preparedAt &&
      version.files.length === 1 &&
      version.files[0].path === ".env" &&
      version.files[0].sha256 === receipt.sha256
    );
  };
  return {
    prepared: prepared && matches(prepared) ? prepared : null,
    running: running && running.observedAt <= now && matches(running) ? running : null,
  };
}

// Older REST servers only supply versions. Missing observations are unknown, not drift.
const releases = historySchema.extend({
  protected: z.boolean().optional(),
  evidence: z.unknown().optional(),
});
export function releaseHistory(scope: RuntimeScope, raw: unknown) {
  const result = parseContract(releases, raw);
  for (const v of result.versions) assertNamespace(scope, v);
  const evidence = observedRelease(scope, result.versions, result.evidence);
  return { versions: result.versions, protected: result.protected ?? null, evidence };
}
