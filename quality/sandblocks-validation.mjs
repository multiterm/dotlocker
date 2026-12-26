import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// @sandblocks/cli 0.8.0 bundles the full manifest validator. Its YAML loader
// uses Bun's import.meta.require for process and buffer. Adapt only that loader
// binding for Node. Pin the reviewed bundle, not just its package version.
const cli = new URL("../node_modules/@sandblocks/cli/dist/cli.js", import.meta.url);
const digest = "b11bdd4a7441124b512db9bd227c81ca5cde760b59fa258ac4d4eeab645cee91";

export function validateManifest(manifest) {
  const source = readFileSync(cli);
  assert.equal(
    createHash("sha256").update(source).digest("hex"),
    digest,
    "Sandblocks CLI changed; review Node validator compatibility before use",
  );
  const validator = source
    .toString("utf8")
    .replace(
      "var __require = import.meta.require;",
      'import { createRequire } from "node:module"; var __require = createRequire(import.meta.url);',
    );
  // The CLI reads .sandblocks/config.env from cwd even for local validation.
  // Invoke its exported command directly (import.meta.main varies by Node version).
  const dir = mkdtempSync(join(tmpdir(), "dotlocker-validate-"));
  try {
    writeFileSync(join(dir, "sandblocks.yml"), manifest, { mode: 0o600 });
    writeFileSync(join(dir, "validator.mjs"), validator, { mode: 0o600 });
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        'import { run } from "./validator.mjs"; await run(["validate", ".", "--json"]);',
      ],
      { cwd: dir, env: { HOME: dir, CI: "1", NO_COLOR: "1" }, encoding: "utf8", timeout: 15000 },
    );
    // Do not print upstream error text: a manifest could contain sensitive fields.
    if (result.status !== 0) throw new Error("Sandblocks manifest validation failed");
    const report = JSON.parse(result.stdout);
    assert.equal(report.manifest, "sandblocks.yml");
    assert.deepEqual(report.sources, ["sandblocks.yml"]);
    assert.match(report.digest, /^sha256:[a-f0-9]{64}$/);
    return report.digest;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
