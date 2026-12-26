import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, relative } from "node:path";
import ts from "typescript";
import { assertPublicAsset } from "./public-assets.mjs";
import { validateManifest } from "./sandblocks-validation.mjs";

const root = resolve(import.meta.dirname, "..");
process.chdir(root);
// Rune caching is disabled at the configuration level, before input discovery.
// No ambient provider URLs, bindings, preload hooks, or registry tokens.
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  CI: "1",
  NO_COLOR: "1",
  npm_config_offline: "true",
};
const bin = (name) => resolve("node_modules/.bin", name);
const pkg = (name) =>
  `packages/${["site", "webui", "mcp"].includes(name) ? "apps" : "libs"}/${name}`;
const order = [
  "shared",
  "client",
  "server",
  "gds",
  "ui",
  "ui-shared",
  "site",
  "webui",
  "cli",
  "mcp",
];
const packages = order.map(pkg);
const omitted = new Set([
  ".git",
  ".worktrees",
  "node_modules",
  ".sandblocks",
  ".rune",
  ".locker",
  "coverage",
]);
function walk(dir, dist = false) {
  if (!existsSync(dir)) return [];
  assert.ok(lstatSync(dir).isDirectory(), `not a directory: ${dir}`);
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((item) => {
      if (omitted.has(item.name) || (!dist && item.name === "dist") || item.name.startsWith(".env"))
        return [];
      const path = join(dir, item.name);
      return item.isDirectory() ? walk(path, dist) : item.isFile() ? [path] : [];
    })
    .sort();
}
const workspace = ["apps", "libs"].flatMap((group) =>
  readdirSync("packages/" + group, { withFileTypes: true })
    .filter((f) => f.isDirectory() && !omitted.has(f.name))
    .map((f) => `packages/${group}/${f.name}`)
    .filter((dir) => existsSync(join(dir, "package.json"))),
);
assert.deepEqual(
  [...packages].sort(),
  workspace.sort(),
  "update package coverage before adding a workspace",
);
const sources = [...packages, ...["scripts", "configs", "quality", "tests"]]
  .flatMap((d) => walk(d))
  .filter((p) => /\.(mjs|[jt]sx?|css)$/.test(p));
function run(command, args, { cwd = root, capture = false, extra = {} } = {}) {
  const r = spawnSync(command, args, {
    cwd,
    env: { ...env, ...extra },
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
    timeout: 240000,
    maxBuffer: 16777216,
  });
  if (r.status !== 0) {
    // Do not dump test payloads, credentials or environment on failure.
    throw Error(
      `${relative(root, command)} ${args[0]} failed (${r.error?.code ?? r.signal ?? r.status}); rerun the failing suite in isolation`,
    );
  }
  return r.stdout;
}
function vitest(name, include = () => true, extra = {}) {
  const dir = pkg(name);
  const expected = walk(`${dir}/tests`).filter((p) => p.endsWith(".test.ts") && include(p));
  assert.ok(expected.length, `no tests: ${name}`);
  // CLI tests write to stdout directly. Never parse their output as a test report.
  const scratch = mkdtempSync(join(tmpdir(), "dotlocker-vitest-"));
  const output = join(scratch, "report.json");
  let report;
  try {
    run(
      bin("vitest"),
      [
        "run",
        "--config",
        `${dir}/configs/vitest.config.ts`,
        "--no-cache",
        "--exclude",
        "**/.worktrees/**",
        "--reporter=json",
        "--outputFile",
        output,
        ...expected.map((p) => relative(dir, p)),
      ],
      { capture: true, extra },
    );
    report = JSON.parse(readFileSync(output, "utf8"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  assert.deepEqual(
    report.testResults.map((t) => relative(root, t.name)).sort(),
    expected.sort(),
    `missing suite: ${name}`,
  );
  assert.ok(
    report.success &&
      report.numTotalTests === report.numPassedTests &&
      report.testResults.every(
        (t) =>
          t.assertionResults.length > 0 && t.assertionResults.every((a) => a.status === "passed"),
      ),
    `skipped or empty suite: ${name}`,
  );
  console.log(`${name}: ${report.numPassedTests} passed in ${expected.length} files`);
}
function nodeTests(files) {
  assert.ok(files.length, "missing node tests");
  for (const file of files) {
    const report = run(process.execPath, ["--test", "--test-reporter=tap", file], {
      capture: true,
    });
    assert.ok(/^# pass [1-9]\d*$/m.test(report), file);
    for (const count of ["skipped", "todo", "fail", "cancelled"])
      assert.ok(new RegExp(`^# ${count} 0$`, "m").test(report), file);
    console.log(`${file}: ${report.match(/^# pass (\d+)$/m)[1]} passed`);
  }
}
function lint(write = false) {
  for (const path of sources) {
    if (path.endsWith(".css")) continue;
    const text = readFileSync(path, "utf8");
    if (path.endsWith(".mjs")) run(process.execPath, ["--check", path]);
    if (!/packages\/(apps\/(site|webui)|libs\/(ui|ui-shared|shared|gds))\/src\//.test(path))
      continue;
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    function check(node) {
      const spec =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) &&
              (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                node.expression.getText() === "require")
            ? node.arguments[0]
            : null;
      if (spec)
        assert.doesNotMatch(
          spec.getText(),
          /node:|@dotlocker\/(server|dotlocker|client)|better-sqlite3|@aws-sdk|fastify|postgres|\/server\/|\/client\//,
          path,
        );
      ts.forEachChild(node, check);
    }
    check(file);
  }
  run(bin("prettier"), [write ? "--write" : "--check", ...sources]);
}
const built = new Set();
function build(name) {
  if (built.has(name)) return;
  const dir = pkg(name);
  if (name === "mcp") run(bin("tsc"), ["-p", dir]);
  else if (name !== "gds")
    run(bin("vite"), ["build", "-c", "configs/vite.config.ts"], { cwd: dir });
  if (name === "cli")
    cpSync(`${pkg("webui")}/dist`, `${dir}/dist/webui`, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  const manifest = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"));
  function checkPaths(obj) {
    if (typeof obj === "string")
      assert.ok(lstatSync(join(dir, obj)).isFile(), `${dir}: missing ${obj}`);
    else for (const value of Object.values(obj ?? {})) checkPaths(value);
  }
  checkPaths(manifest.exports);
  checkPaths(manifest.bin);
  if (["site", "webui", "cli"].includes(name)) {
    const publicDir = `${dir}/dist${name === "cli" ? "/webui" : ""}`;
    assert.ok(existsSync(`${publicDir}/index.html`), `missing built ${name}`);
    for (const path of walk(publicDir, true)) {
      if (!/\.(?:css|js|html|map)$/.test(path)) continue;
      assertPublicAsset(path, readFileSync(path, "utf8"));
    }
  }
  built.add(name);
}
function buildAll() {
  order.forEach(build);
}
function typecheck() {
  for (const name of order) {
    run(bin("tsc"), ["--noEmit", "-p", pkg(name)]);
    // Downstream manifests refer to dist declarations, including on clean installs.
    if (["shared", "server", "client", "ui", "ui-shared", "cli"].includes(name)) {
      if (name === "cli") build("webui");
      build(name);
    }
  }
}
function unit() {
  buildAll();
  for (const name of ["shared", "client", "server", "cli"])
    vitest(name, (p) => !p.endsWith("/object-store.test.ts"));
  nodeTests(sources.filter((p) => p.startsWith("scripts/") && p.endsWith(".test.mjs")));
}
function contracts() {
  buildAll();
  const required = [
    "tests/packed-consumer.test.mjs",
    "tests/runtime-start.test.mjs",
    "tests/metadata-storage.test.mjs",
    "tests/release-evidence.test.mjs",
    `${pkg("mcp")}/tests/stdio.test.mjs`,
  ];
  const contracts = sources.filter(
    (p) =>
      (p.startsWith("tests/") || p.startsWith(pkg("mcp") + "/tests/")) && p.endsWith(".test.mjs"),
  );
  for (const file of required) assert.ok(contracts.includes(file), `missing contract: ${file}`);
  nodeTests(contracts);
}
function ui() {
  buildAll();
  vitest("webui");
}
async function storage() {
  build("shared");
  build("server");
  const local = [
    "files",
    "snapshot-regression",
    "storage-recovery",
    "operational-storage",
    "retention",
    "webhook-worker",
  ].map((name) => `${pkg("server")}/tests/${name}.test.ts`);
  for (const file of local) assert.ok(sources.includes(file), `missing storage suite: ${file}`);
  vitest("server", (p) => local.includes(p));
  nodeTests(["tests/metadata-storage.test.mjs"]);
  const { storageFixtures } = await import("./storage.mjs");
  await storageFixtures((extra) =>
    vitest("server", (p) => p.endsWith("/object-store.test.ts"), extra),
  );
}
function validate() {
  console.log("Sandblocks manifest:", validateManifest(readFileSync("sandblocks.yml")));
}
function staticChecks() {
  lint();
  typecheck();
  validate();
}
const tasks = {
  build: buildAll,
  typecheck,
  lint,
  validate,
  format: () => lint(true),
  test: unit,
  "test-unit": unit,
  "test-contracts": contracts,
  "test-ui": ui,
  "quality-playwright": ui,
  "test-storage": storage,
  "quality-static": staticChecks,
  "validate-runtime": () => {
    buildAll();
    nodeTests(["tests/runtime-start.test.mjs"]);
  },
  "quality-gate": async () => {
    staticChecks();
    unit();
    contracts();
    ui();
    await storage();
  },
};
const target = process.argv[2];
assert.ok(Object.hasOwn(tasks, target), "unknown workspace check");
await tasks[target]();
