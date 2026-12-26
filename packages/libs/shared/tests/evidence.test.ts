import { expect, it } from "vitest";
import { deploymentState, preparationSchema, runningSchema } from "../src/index.js";

const plan = {
  org: "acme",
  repo: "api",
  runtime: "preview",
  version: "1".repeat(64),
  sha256: "2".repeat(64),
  revision: "3".repeat(40),
  candidate: "test-1",
  preparedAt: 100,
};
const processReport = { ...plan, loadedAt: 110, observedAt: 120 };
it("requires evidence of a loaded process, not a configured release or a liveness response", () => {
  for (const invalid of [
    undefined,
    plan,
    { ok: true, releaseSnapshot: plan.version },
    { ...processReport, observedAt: 90 },
    { ...processReport, loadedAt: 95 },
    { ...processReport, observedAt: 201 },
    { ...processReport, org: "other" },
  ])
    expect(deploymentState(plan, invalid, 200)).toBe("unknown");
  expect(deploymentState(plan, processReport, 200)).toBe("current");
  expect(deploymentState(plan, processReport, 500000)).toBe("stale");
});
it("detects mismatched provenance including a re-preparation of identical bytes", () => {
  for (const change of [
    { candidate: "other" },
    { revision: "a".repeat(40) },
    { version: "b".repeat(64) },
    { sha256: "c".repeat(64) },
    { preparedAt: 105 },
  ])
    expect(deploymentState(plan, { ...processReport, ...change }, 200)).toBe("drifted");
  expect(preparationSchema.safeParse({ ...plan, token: "redact" }).success).toBe(false);
  expect(runningSchema.safeParse({ ...processReport, values: [] }).success).toBe(false);
});
