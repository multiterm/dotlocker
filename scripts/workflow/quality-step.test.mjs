import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { qualityStep } from "./quality-step.mjs";
import { validateManifest } from "../../quality/sandblocks-validation.mjs";

const project = (name) => readFileSync(new URL(`../../${name}`, import.meta.url), "utf8");
const steps = ["quality-static", "build", "validate-runtime"];
test("every Sandblocks environment requires frozen setup, static quality, build and isolated validation", () => {
  const manifest = project("sandblocks.yml");
  assert.equal(manifest.match(/^    pipeline:/gm)?.length, 3);
  assert.equal(
    manifest.match(/^    pipeline: \[quality-static, build, validate-runtime\]$/gm)?.length,
    3,
  );
  for (const step of ["setup", ...steps]) {
    const invocation = `[node, scripts/workflow/quality-step.mjs, ${step}]`;
    assert.ok(
      manifest.includes(
        step === "setup" ? `  setup: ${invocation}` : `  ${step}:\n    command: ${invocation}`,
      ),
    );
  }
  assert.doesNotMatch(manifest, /minimumReleaseAge|bootstrap|(?:DOTLOCKER|PLUTO|TENANCY)_/i);
  const workspace = project("pnpm-workspace.yaml");
  assert.match(workspace, /^minimumReleaseAge: [1-9]\d*$/m);
  for (const match of workspace.matchAll(/^  - '(@[^']+)'$/gm)) {
    assert.match(match[1], /^@[a-z-]+\/[a-z-]+@\d+\.\d+\.\d+(?:-b\.\d+)?$/);
    assert.ok(project("pnpm-lock.yaml").includes(`  '${match[1]}':`));
  }
});
test("the pinned Sandblocks validator runs under Node and rejects YAML, schema and graph failures", () => {
  const source = project("sandblocks.yml");
  const digest = validateManifest(source);
  assert.equal(validateManifest(`# folded out of digest\n${source}`), digest);
  assert.notEqual(validateManifest(source.replace("name: dotlocker", "name: another")), digest);
  for (const broken of [
    "version: [",
    source.replace("timeout: 20m", "timeout: 0"),
    source.replace("pipeline: [quality-static,", "pipeline: [unknown-task,"),
    source.replace("services: [dotlocker]", "services: [missing]"),
  ])
    assert.throws(() => validateManifest(broken), /manifest validation failed/);
});

test("setup and Rune do not pass managed credentials, provider configuration or Node preload options to children", () => {
  const input = {
    PATH: "/bin",
    HOME: "/home/fixture",
    DOTLOCKER_TOKEN: "fixture-only",
    TENANCY_APPLICATION_TOKEN: "fixture-only",
    DATABASE_URL: "fixture-only",
    NODE_OPTIONS: "--require fixture-only",
    NPM_CONFIG_USERCONFIG: "fixture-only",
    SANDBLOCKS_RUNTIME: "production",
    NODE_ENV: "production",
  };
  for (const step of ["setup", ...steps]) {
    const plan = qualityStep(step, input);
    assert.deepEqual(
      plan.argv,
      step === "setup"
        ? ["corepack", "pnpm", "install", "--frozen-lockfile"]
        : ["corepack", "pnpm", "exec", "rune", step],
    );
    assert.deepEqual(plan.env, { PATH: input.PATH, HOME: input.HOME, CI: "1", NO_COLOR: "1" });
    assert.equal(JSON.stringify(plan).includes("fixture-only"), false);
  }
  for (const rejected of ["", undefined, "release", "deploy", "--help", "build; command"])
    assert.throws(() => qualityStep(rejected, input));
});
