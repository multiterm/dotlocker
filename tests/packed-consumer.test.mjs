import { test } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { deploymentState } from "../packages/libs/client/dist/index.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  readdirSync,
  statSync,
  existsSync,
  realpathSync,
} from "node:fs";
import { join, resolve, dirname } from "node:path";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  buildServer,
  openDb,
  createOrg,
  FileStore,
  mintToken,
  signedReleaseEvidence,
} from "../packages/libs/cli/dist/server/index.js";
import { fixtureObservers } from "./fixtures/signed-evidence.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const env = { PATH: process.env.PATH, HOME: process.env.HOME, CI: "1", npm_config_offline: "true" };
const run = promisify(execFile);
async function tool(cwd, bin, args) {
  try {
    return await run(bin, args, { cwd, env, timeout: 60000 });
  } catch (e) {
    throw new Error(`${bin} failed: ${e.stdout?.slice(-1200)} ${e.stderr?.slice(-1200)}`);
  }
}
// Select the frozen workspace's dependency versions, without ever installing a
// workspace link into the consumer. Use parent-specific overrides for duplicate majors.
function lockedDependencies(workspace, pkg) {
  const overrides = {},
    visited = new Set();
  function visit(base, parent, dependencies) {
    for (const name of Object.keys(dependencies ?? {})) {
      const search =
        createRequire(join(base, "package.json")).resolve.paths(`${name}/package.json`) ?? [];
      const manifest = search
        .map((path) => join(path, name, "package.json"))
        .find((path) => existsSync(path));
      assert.ok(manifest, `missing installed dependency ${name}`);
      const path = realpathSync(manifest);
      const dep = JSON.parse(readFileSync(path, "utf8"));
      const key = `${parent.name}@${parent.version}>${name}`;
      assert.equal(dep.name, name);
      overrides[key] = dep.version;
      if (visited.has(path)) continue;
      visited.add(path);
      visit(dirname(path), dep, dep.dependencies);
    }
  }
  visit(workspace, pkg, pkg.dependencies);
  return overrides;
}
async function consumer(t, lib) {
  const dir = mkdtempSync(join(tmpdir(), "dotlocker-package-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(root, "packages/libs", lib);
  const pkg = JSON.parse(readFileSync(join(workspace, "package.json"), "utf8"));
  for (const hook of ["prepack", "prepare", "postpack"])
    assert.ok(!pkg.scripts?.[hook], "pack lifecycle hooks require review");
  await tool(workspace, "pnpm", [
    "pack",
    "--config.ignore-scripts=true",
    "--pack-destination",
    dir,
  ]);
  const archives = readdirSync(dir).filter((f) => f.endsWith(".tgz"));
  assert.equal(archives.length, 1);
  const deps = {
    [pkg.name]: `file:./${archives[0]}`,
    "@types/node": JSON.parse(
      readFileSync(join(root, "node_modules/@types/node/package.json"), "utf8"),
    ).version,
  };
  if (lib === "client")
    Object.assign(deps, {
      e15: "npm:@multiterm/envx@0.4.1-b.15",
      e16: "npm:@multiterm/envx@0.4.1-b.16",
    });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: deps,
      packageManager: "pnpm@11.4.0",
    }),
  );
  const store = dirname((await tool(root, "pnpm", ["store", "path"])).stdout.trim());
  writeFileSync(
    join(dir, "pnpm-workspace.yaml"),
    JSON.stringify({ packages: ["."], overrides: lockedDependencies(workspace, pkg) }),
  );
  await tool(dir, "pnpm", ["install", "--offline", "--ignore-scripts", "--store-dir", store]);
  const installed = realpathSync(join(dir, "node_modules", pkg.name));
  assert.ok(installed.startsWith(realpathSync(dir) + "/"));
  const packed = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(packed.dependencies).sort(), Object.keys(pkg.dependencies).sort());
  for (const spec of Object.values(packed.dependencies))
    assert.doesNotMatch(spec, /^(?:workspace|catalog|link|file):/);
  const names = readdirSync(join(dir, "node_modules/.pnpm"));
  if (lib === "client")
    assert.ok(
      !names.some((name) =>
        /^(?:@dotlocker\+(?:shared|server|webui)|better-sqlite3|postgres|fastify|react|@aws-sdk)/.test(
          name,
        ),
      ),
    );
  const usage =
    lib === "client"
      ? `import {PlutoClient,defineConfig,verifyManifest,type RuntimeScope} from '@dotlocker/client';
    const s:RuntimeScope={org:'aa',repo:'r',runtime:'t'}; defineConfig(s); void verifyManifest; void PlutoClient;`
      : `import {defineConfig} from '@dotlocker/dotlocker'; import {PlutoClient,verifyManifest} from '@dotlocker/dotlocker/client'; import {buildServer} from '@dotlocker/dotlocker/server';
    defineConfig({}); void buildServer; void PlutoClient; void verifyManifest;`;
  writeFileSync(join(dir, "use.ts"), usage);
  // Check every relative declaration import, including the full CLI's inlined graph.
  for (const name of readdirSync(join(installed, "dist"), { recursive: true }).filter((s) =>
    s.endsWith(".d.ts"),
  )) {
    const path = join(installed, "dist", name);
    const dts = readFileSync(path, "utf8");
    assert.doesNotMatch(dts, /['"]@dotlocker\/|['"]\.{1,2}\/[^'"]+\.ts['"]/);
    for (const [, spec] of dts.matchAll(/['"](\.{1,2}\/[^'"]+)\.js['"]/g))
      assert.ok(existsSync(resolve(path, "..", spec + ".d.ts")), `${name}: missing ${spec}`);
  }
  await tool(dir, join(root, "node_modules/.bin/tsc"), [
    "--strict",
    "--module",
    "NodeNext",
    "--target",
    "ES2022",
    "--types",
    "node",
    "--noEmit",
    ...(lib === "cli" ? ["--skipLibCheck"] : []),
    "use.ts",
  ]);
  await tool(dir, process.execPath, [
    "--input-type=module",
    "-e",
    lib === "client"
      ? `import {PlutoClient,verifyManifest} from '@dotlocker/client'; if (!PlutoClient || !verifyManifest) throw Error()`
      : `import {defineConfig} from '@dotlocker/dotlocker'; import {PlutoClient} from '@dotlocker/dotlocker/client'; import {buildServer} from '@dotlocker/dotlocker/server'; if (!defineConfig || !PlutoClient || !buildServer) throw Error()`,
  ]);
  return dir;
}

test("packed full CLI preserves root, client and server exports", async (t) => {
  const dir = await consumer(t, "cli");
  for (const name of ["SKILL.md", "SPEC.md"]) {
    const installed = readFileSync(join(dir, "node_modules/@dotlocker/dotlocker", name), "utf8");
    assert.equal(
      installed,
      readFileSync(join(root, "docs", name), "utf8"),
      `packaged ${name} is stale`,
    );
  }
  for (const name of ["dotlocker", "pluto"])
    assert.match(
      (await tool(dir, join(dir, "node_modules/.bin", name), ["--help"])).stdout,
      /serve/,
    );
});

test("standalone packed client: initialize, review, publish, pin, deny, run, diff and append restore", async (t) => {
  for (const key of [
    "DOTLOCKER_DATABASE_URL",
    "PLUTO_DATABASE_URL",
    "DATABASE_URL",
    "DOTLOCKER_S3_ENDPOINT",
  ])
    assert.ok(!process.env[key], "run with a scrubbed environment");
  const dir = await consumer(t, "client");
  const bin = join(dir, "node_modules/.bin/dotlocker");
  const db = openDb(":memory:");
  const org = "acme",
    repo = "fixtures",
    runtime = "preview",
    prefix = `${org}/${repo}/${runtime}`;
  createOrg(db, org);
  const observers = fixtureObservers({ org, repo, runtime }, join(dir, "observations.json"));
  const app = await buildServer({
    releaseEvidence: signedReleaseEvidence(observers.config),
    db,
    store: new FileStore({ root: join(dir, "objects") }),
    managedRuntimes: [prefix],
  });
  t.after(async () => {
    await app.close();
    if (db.open) db.close();
  });
  const calls = [];
  app.addHook("onRequest", async (req) => {
    calls.push(req.method);
  });
  const server = await app.listen({ host: "127.0.0.1", port: 0 });
  const grant = (access) => ({ path: prefix + "/**", access });
  const writer = mintToken(db, { org, scopes: [grant("read"), grant("write")] }).plaintext;
  const reader = mintToken(db, { org, scopes: [grant("read")] }).plaintext;
  const bindings = {
    PATH: env.PATH,
    CI: "1",
    NODE_ENV: "production",
    SANDBLOCKS_RUNTIME: runtime,
    DOTLOCKER_TOKEN: writer,
  };
  const nested = join(dir, "packages/app");
  mkdirSync(nested, { recursive: true });
  async function cli(args, { cwd = nested, vars = bindings, exit = 0 } = {}) {
    let result;
    try {
      result = await run(bin, [args[0], "--json", ...args.slice(1)], {
        cwd,
        env: vars,
        timeout: 15000,
      });
    } catch (e) {
      result = e;
    }
    const text = result.stderr + result.stdout;
    assert.ok(
      ![writer, reader, "encrypted:", "PRIVATE_KEY"].some((s) => text.includes(s)),
      "non-redacted command output",
    );
    assert.equal(
      result.code ?? 0,
      exit,
      `${args[0]} returned ${result.code}: ${result.stderr.slice(0, 200)}`,
    );
    assert.equal(exit ? result.stdout : result.stderr, "");
    return JSON.parse(exit ? result.stderr : result.stdout);
  }
  const init = [
    "init",
    "--profile",
    "sandblocks",
    "--server",
    server,
    "--org",
    org,
    "--repo",
    repo,
  ];
  const options = { cwd: dir, vars: { PATH: env.PATH, CI: "1" } };
  assert.equal((await cli([...init, "--dry-run"], options)).created, false);
  assert.equal(existsSync(join(dir, "config")), false);
  assert.equal((await cli(init, options)).created, true);
  assert.equal((await cli(init, { ...options, exit: 4 })).error, "DOTLOCKER_CONFLICT");
  assert.equal((await cli(["doctor"])).namespace, prefix);
  const src = join(dir, "input");
  mkdirSync(src);
  const envx = await import(pathToFileURL(join(dir, "node_modules/e16/dist/index.js")));
  const { publicKey, privateKey } = envx.generateKeyPair();
  const samples = { A: randomBytes(24).toString("hex"), B: randomBytes(24).toString("hex") };
  const encrypted = Object.fromEntries(
    Object.entries(samples).map(([k, v]) => [
      k,
      `EXAMPLE=${envx.encryptValueAsymmetric(v, publicKey)}\n`,
    ]),
  );
  const payload = (letter) => encrypted[letter];
  const sha = (v) => createHash("sha256").update(v).digest("hex");
  const config = join(dir, "config/dotlocker.config.ts");
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace('"required": []', '"required": ["EXAMPLE"]'),
  );
  const input = join(src, ".env.preview");
  writeFileSync(input, payload("A"));
  const plan = await cli(["plan", src]);
  assert.deepEqual(plan.added, [".env"]);
  assert.equal(plan.expectedVersion, "empty");
  assert.equal(
    plan.treeHash,
    sha(`.env\0${sha(payload("A"))}\0${Buffer.byteLength(payload("A"))}\n`),
  );
  assert.deepEqual(calls, ["GET"]);
  assert.equal(existsSync(join(dir, ".locker")), false);
  const publish = (ref) => ["push", src, "--expected-version", ref];
  const first = await cli(publish(plan.expectedVersion));
  assert.equal(first.created, true);
  assert.equal((await cli(publish(first.hash))).created, false);
  writeFileSync(input, payload("B"));
  assert.equal(
    (await cli(publish(first.hash), { vars: { ...bindings, DOTLOCKER_TOKEN: reader }, exit: 3 }))
      .error,
    "DOTLOCKER_FORBIDDEN",
  );
  const second = await cli(publish(first.hash));
  assert.notEqual(first.hash, second.hash);
  const before = calls.length;
  assert.equal((await cli(publish(first.hash), { exit: 4 })).error, "DOTLOCKER_CONFLICT");
  assert.deepEqual(calls.slice(before), ["GET"]);
  const report = await cli(["status"]);
  assert.equal(report.head, second.hash);
  assert.deepEqual(report.deployment.resource, { path: prefix + "/**", access: "read" });
  assert.deepEqual(report.deployment.requiredGrants, [
    "dotlocker:metadata:read",
    "dotlocker:secrets:read",
  ]);
  assert.ok(report.deployment.prepare.endsWith(`--version=${second.hash}`));
  const reviewStart = calls.length;
  const preview = await cli(["setup", "sandblocks"]);
  assert.equal(preview.prepare, report.deployment.prepare);
  assert.equal(preview.managedLayout, "single-env");
  assert.deepEqual((await cli(["setup", "mcp"])).requiredGrants, ["dotlocker:metadata:read"]);
  assert.deepEqual(calls.slice(reviewStart), ["GET", "GET"]);
  assert.equal((await cli(["doctor", "--inspect-prepared"])).schema.state, "missing");
  assert.deepEqual((await cli(["diff", first.hash.slice(0, 12), second.hash])).changed, [".env"]);
  assert.equal((await cli(["pull", "--version", first.hash])).hash, first.hash);
  const active = join(dir, ".locker/preview/.env");
  assert.ok(readFileSync(active, "utf8") === payload("A"));
  assert.equal(statSync(active).mode & 0o777, 0o600);
  const inspected = calls.length;
  const inspect = async () => (await cli(["doctor", "--inspect-prepared"])).schema;
  assert.equal((await inspect()).state, "matches");
  writeFileSync(active, payload("A").replace("EXAMPLE=", "OTHER="));
  assert.deepEqual(await inspect(), {
    state: "missing-required",
    missing: ["EXAMPLE"],
    additionalCount: 1,
  });
  writeFileSync(active, "EXAMPLE=synthetic-invalid");
  assert.deepEqual(await inspect(), { state: "policy-failed" });
  writeFileSync(active, payload("A"));
  assert.equal(calls.length, inspected);
  const receipt = join(dir, ".locker/.dotlocker-receipts/preview.json");
  const planned = () => ({
    org,
    repo,
    runtime,
    version: first.hash,
    sha256: sha(payload("A")),
    candidate: "synthetic-1",
    revision: "a".repeat(40),
    preparedAt: Date.parse(JSON.parse(readFileSync(receipt, "utf8")).updatedAt),
  });
  const prepared = planned();
  assert.equal((await cli(["drift"])).state, "unknown");
  copyFileSync(join(root, "tests/fixtures/consumer-start.mjs"), join(dir, "start.mjs"));
  writeFileSync(
    join(dir, "rune.config.json"),
    JSON.stringify({ cache: { enabled: false }, scripts: { start: "node start.mjs" } }),
  );
  for (const name of [".env", ".env.local", ".env.prod", ".env.preview"])
    writeFileSync(join(dir, name), "CASCADE_MARKER=unexpected\n");
  const keys = join(dir, "consumer.keys");
  const setKey = (key) => writeFileSync(keys, `ENVX_PRIVATE_KEY_PREVIEW=${key}\n`, { mode: 0o600 });
  const redacted = (text) =>
    assert.ok(
      ![reader, writer, privateKey, ...Object.values(samples), "PRIVATE_KEY", "encrypted:"].some(
        (v) => text.includes(v),
      ),
      "consumer leaked material",
    );
  redacted(readFileSync(receipt, "utf8"));
  async function start(alias, fail = false, extra = {}) {
    const vars = {
      PATH: env.PATH,
      HOME: dir,
      CI: "1",
      NODE_ENV: "production",
      SANDBLOCKS_RUNTIME: runtime,
      ENVX_ENV: runtime,
      ENVX_RUNTIME: runtime,
      REVIEWED_VERSION: first.hash,
      FIXTURE_ENVX: alias,
      FIXTURE_DIGEST: sha(samples.A),
      SOURCE_REVISION: prepared.revision,
      CANDIDATE_ID: prepared.candidate,
      ...extra,
    };
    let result;
    try {
      result = await run(join(root, "node_modules/.bin/rune"), ["start"], {
        cwd: dir,
        env: vars,
        timeout: 15000,
      });
    } catch (e) {
      result = e;
    }
    redacted(result.stdout + result.stderr);
    const line = result.stdout.split("\n").find((s) => s.startsWith("running:"));
    if (fail) {
      assert.notEqual(result.code ?? 0, 0);
      assert.ok(!line);
      return;
    }
    assert.equal(result.code ?? 0, 0, `consumer start failed: ${alias}`);
    assert.ok(line, "application must report running evidence");
    return JSON.parse(line.slice(8));
  }
  let running;
  for (const alias of ["e15", "e16"]) {
    setKey(privateKey);
    running = await start(alias);
    assert.equal(deploymentState(prepared, running), "current");
    assert.equal(deploymentState({ ...prepared, version: second.hash }, running), "drifted");
    assert.equal(deploymentState(prepared, running, running.observedAt + 300001), "stale");
    await start(alias, true, { ENVX_ENV: "prod" });
    await start(alias, true, { EXAMPLE: "platform-conflict" });
    setKey(envx.generateKeyPair().privateKey);
    await start(alias, true);
  }
  const signedRunning = observers.signed("running", running);
  const signedPreparation = observers.signed("prepared", prepared);
  observers.replace({
    prepared: signedPreparation,
    running: observers.signed("running", running, "prepared"),
  });
  assert.equal((await cli(["drift"])).state, "unknown");
  observers.replace({ prepared: signedPreparation, running: signedRunning });
  const current = await cli(["drift"]);
  assert.equal(current.state, "current");
  assert.equal(current.latest, second.hash);
  assert.equal(current.running.version, first.hash);
  const replacement = {
    ...prepared,
    version: second.hash,
    sha256: sha(payload("B")),
    candidate: "synthetic-2",
  };
  observers.replace({
    prepared: observers.signed("prepared", replacement),
    running: signedRunning,
  });
  assert.equal((await cli(["drift"])).state, "drifted");
  rmSync(keys);
  writeFileSync(active, payload("B"));
  setKey(privateKey);
  await start("e16", true);
  await cli(["pull", "--version", first.hash]);
  assert.equal(deploymentState(planned(), await start("e16")), "current");
  rmSync(keys);
  assert.equal(existsSync(join(dir, ".cache/rune")), false);
  writeFileSync(
    join(nested, "probe.mjs"),
    `import {readFileSync} from 'node:fs';
    import {createHash} from 'node:crypto';
    const allowed=Object.keys(process.env).every(k=>!/(TOKEN|SECRET|PRIVATE|SANDBLOCKS|CUSTOM)/.test(k));
    console.log(JSON.stringify({allowed,runtime:process.env.ENVX_RUNTIME,matched:createHash('sha256').update(readFileSync(process.env.ENVX_DIR+'/.env')).digest('hex')==='${sha(payload("B"))}',args:process.argv.slice(2)}));`,
  );
  const child = await cli(
    ["exec", "--version", second.hash, "--", process.execPath, "probe.mjs", "--version", "0001"],
    { vars: { ...bindings, CUSTOM: "synthetic", PLUTO_TOKEN: "synthetic" } },
  );
  assert.deepEqual(child, { allowed: true, runtime, matched: true, args: ["--version", "0001"] });
  const restore = await cli(["rollback", first.hash, "--expected-version", second.hash]);
  assert.equal(restore.restoredFrom, first.hash);
  assert.notEqual(restore.hash, first.hash);
  const history = await cli(["versions"]);
  assert.equal(history.length, 3);
  assert.equal(history[0].parentHash, second.hash);
  assert.equal((await cli(["sync"])).hash, restore.hash);
  assert.ok(readFileSync(active, "utf8") === payload("A"));
  // Sandblocks 0.8.0 deletes its entire target before delegation. Only give it
  // a disposable root, never the actual activation directory or a real binding.
  const temp = join(dir, "disposable-prepare");
  mkdirSync(temp);
  writeFileSync(join(temp, "sentinel"), "fixture");
  const legacy = await run(
    join(root, "node_modules/.bin/sandblocks-runtime"),
    ["prepare", dir, "--target", "disposable-prepare"],
    {
      cwd: dir,
      env: { ...bindings, DOTLOCKER_TOKEN: reader, DOTLOCKER_TARGET_DIR: "disposable-prepare" },
      timeout: 15000,
    },
  );
  redacted(legacy.stdout + legacy.stderr);
  assert.ok(readFileSync(join(temp, runtime, ".env"), "utf8") === payload("A"));
  assert.equal(
    existsSync(join(temp, "sentinel")),
    false,
    "requalify adapter if pre-delete changes",
  );
  assert.ok(readFileSync(active, "utf8") === payload("A"));
});
