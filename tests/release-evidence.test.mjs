import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  writeFileSync,
  symlinkSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signedReleaseEvidence } from "../packages/libs/cli/dist/server/index.js";
import { fixtureObservers } from "./fixtures/signed-evidence.mjs";

const scope = { org: "acme", repo: "portal", runtime: "preview" };
const prepared = {
  ...scope,
  version: "1".repeat(64),
  sha256: "2".repeat(64),
  revision: "a".repeat(40),
  candidate: "fixture-1",
  preparedAt: 100,
};
const running = { ...prepared, loadedAt: 200, observedAt: 300 };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "dotlocker-observations-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "observations.json");
  const { config, signed, replace } = fixtureObservers(scope, file);
  const read = signedReleaseEvidence(config);
  const observe = (selected = scope) => read(selected, AbortSignal.timeout(2000));
  const pair = { prepared: signed("prepared", prepared), running: signed("running", running) };
  return { file, config, signed, replace, observe, pair };
}

test("the operator pins distinct observer roles and exact namespaces, never a caller-provided URL", () => {
  assert.equal(signedReleaseEvidence(undefined), undefined);
  const [rule] = JSON.parse(fixtureObservers(scope, join(tmpdir(), "fixture.json")).config);
  for (const bad of [
    "",
    null,
    [rule, rule],
    [{ ...rule, runningKey: rule.preparationKey }],
    [{ ...rule, preparationKey: "not-a-key" }],
    [{ ...rule, file: "https://other.invalid" }],
    [{ ...rule, file: "relative.json" }],
    [{ ...rule, caller: "untrusted" }],
    [{ ...rule, runtime: ".." }],
    [
      rule,
      { ...rule, runtime: "dev", preparationKey: rule.runningKey, runningKey: rule.preparationKey },
    ],
  ])
    assert.throws(() => signedReleaseEvidence(JSON.stringify(bad)), {
      code: "PLUTO_CONFIG_INVALID",
    });
});

test("authenticates each observation independently and never accepts a role swap, tamper, extra field or namespace substitution", async (t) => {
  const { signed, replace, observe, pair } = fixture(t);
  replace(pair);
  assert.deepEqual(await observe(), { prepared, running });
  assert.equal(await observe({ ...scope, repo: "someone-else" }), null);
  for (const wrong of [
    { ...pair.running, payload: signed("running", { ...running, observedAt: 400 }).payload },
    signed("running", running, "prepared"),
    signed("prepared", running, "running"),
    signed("running", { ...running, runtime: "prod" }),
    signed("running", { ...running, extra: "private fixture" }),
    { ...pair.running, signature: pair.running.signature + "=" },
    running,
    undefined,
  ]) {
    replace({ ...pair, running: wrong });
    assert.deepEqual(await observe(), { prepared, running: null });
  }
  replace({ ...pair, prepared: signed("prepared", prepared, "running") });
  assert.deepEqual(await observe(), { prepared: null, running });
});

test("missing, linked, oversized or incomplete files yield no observation, not cached success", async (t) => {
  const { file, replace, observe, pair } = fixture(t);
  assert.equal(await observe(), null);
  replace(pair);
  assert.deepEqual(await observe(), { prepared, running });
  chmodSync(file, 0o644);
  assert.equal(await observe(), null);
  replace(pair);
  linkSync(file, file + ".link");
  assert.equal(await observe(), null);
  replace(pair);
  renameSync(file, file + ".old");
  symlinkSync(file + ".old", file);
  assert.equal(await observe(), null);
  replace(pair);
  writeFileSync(file, JSON.stringify(pair) + " ".repeat(32 * 1024));
  assert.equal(await observe(), null);
  writeFileSync(file, "{");
  assert.equal(await observe(), null);
});
