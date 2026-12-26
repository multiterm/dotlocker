import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const cwd = join(root, "packages/libs/cli");
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "dotlocker-runtime-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { HOME: dir, DOTLOCKER_DATA_DIR: join(dir, "data"), HOST: "127.0.0.1", PORT: "0" };
}

test("SQLite-only operator commands cannot write shadow records in PostgreSQL mode", (t) => {
  const env = fixture(t);
  for (const key of ["DOTLOCKER_DATABASE_URL", "PLUTO_DATABASE_URL", "DATABASE_URL"]) {
    const child = spawnSync(process.execPath, ["dist/cli.js", "org", "create", "acme"], {
      cwd,
      env: { ...env, [key]: "postgres://127.0.0.1:1/disposable" },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.ok(child.status !== null && child.status > 0);
    assert.match(child.stderr, /DOTLOCKER_CONFIG_INVALID/);
    assert.doesNotMatch(child.stderr, /disposable/);
    assert.equal(existsSync(join(env.DOTLOCKER_DATA_DIR, "pluto.db")), false);
  }
});

test("operator token issue requires private output and explicit broad-write review", async (t) => {
  const env = fixture(t);
  mkdirSync(env.DOTLOCKER_DATA_DIR);
  const { openDb, createOrg } = await import("../packages/libs/server/dist/index.js");
  const db = openDb(join(env.DOTLOCKER_DATA_DIR, "pluto.db"));
  t.after(() => db.close());
  createOrg(db, "acme");
  function issue(binding, ...args) {
    const result = spawnSync(
      process.execPath,
      ["dist/cli.js", "token", "create", "--org", "acme", "--scope", "acme/**:write", ...args],
      {
        env: { ...env, ...binding },
        cwd,
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.equal((result.stdout + result.stderr).includes("plt_"), false);
    assert.notEqual(result.status, null);
    return {
      status: result.status,
      delivered: /^plt_[A-Za-z0-9_-]{12}_[A-Za-z0-9_-]{32}$/.test(result.output[3]),
    };
  }
  const privateOutput = { DOTLOCKER_TOKEN_FD: "3" };
  assert.ok(issue({}, "--confirm-broad-write").status > 0);
  assert.ok(issue(privateOutput).status > 0);
  assert.ok(issue(privateOutput, "--confirm-broad-write", "--label", "keyname:other").status > 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tokens").get().n, 0);
  assert.deepEqual(issue(privateOutput, "--confirm-broad-write"), { status: 0, delivered: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM tokens").get().n, 1);
});

test("operator cannot mint a session or broaden a grant without confirmation", async (t) => {
  const env = fixture(t);
  mkdirSync(env.DOTLOCKER_DATA_DIR);
  const { openDb, createOrg, createUser, listUserGrants } =
    await import("../packages/libs/server/dist/index.js");
  const db = openDb(join(env.DOTLOCKER_DATA_DIR, "pluto.db"));
  t.after(() => db.close());
  const email = "reader@example.test";
  createOrg(db, "acme");
  createUser(db, { email, verified: true, password: "test-only-placeholder" });
  function run(...args) {
    const result = spawnSync(process.execPath, ["dist/cli.js", ...args, "--org", "acme"], {
      env: { ...env, DOTLOCKER_TOKEN_FD: "3" },
      cwd,
      stdio: ["ignore", "pipe", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 5000,
    });
    assert.notEqual(result.status, null);
    assert.equal((result.stdout + result.stderr).includes("plt_"), false);
    return result.status;
  }
  assert.ok(run("token", "create", "--user", email, "--scope", "acme/_session:read") > 0);
  assert.ok(run("grant", "org-admin", email) > 0);
  assert.ok(run("grant", "repo", email, "--repo", "app", "--access", "admin") > 0);
  assert.equal(listUserGrants(db, email).length, 0);
  assert.equal(
    run("grant", "repo", email, "--repo", "app", "--access", "write", "--confirm-broad-write"),
    0,
  );
  assert.ok(run("token", "create", "--user", email, "--scope", "acme/app/dev/**:read") > 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tokens").get().n, 0);
  assert.equal(run("token", "create", "--user", email, "--scope", "acme/app/dev/**:write"), 0);
});

test("legacy login validates descriptor privacy before making a credential request", async (t) => {
  const env = fixture(t);
  let calls = 0;
  const api = createServer((_req, res) => {
    calls++;
    res.end(JSON.stringify({ token: "fixture-session", expiresAt: 123 }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());
  const path = join(env.HOME, "private-session");
  const fd = openSync(path, "wx", 0o600);
  t.after(() => closeSync(fd));
  async function attempt(shared) {
    const child = spawn(process.execPath, ["dist/cli.js", "login", "--json"], {
      cwd,
      env: {
        ...env,
        DOTLOCKER_SERVER: `http://127.0.0.1:${api.address().port}`,
        DOTLOCKER_ORG: "acme",
        DOTLOCKER_EMAIL: "fixture@example.invalid",
        DOTLOCKER_PASSWORD: "fixture-only",
        DOTLOCKER_LOGIN_FD: "3",
      },
      stdio: ["ignore", shared ? fd : "pipe", "pipe", fd],
      timeout: 5000,
    });
    let text = "";
    for (const stream of [child.stdout, child.stderr])
      stream?.on("data", (chunk) => {
        text += chunk;
      });
    const [status] = await once(child, "close");
    assert.equal(text.includes("fixture"), false);
    return status;
  }
  assert.equal(await attempt(true), 2);
  assert.equal(calls, 0);
  assert.equal(statSync(path).size, 0);
  assert.equal(await attempt(false), 0);
  assert.equal(statSync(path).size, "fixture-session".length);
  assert.equal(await attempt(false), 2);
  assert.equal(calls, 1);
});

test("serve rejects a malformed observer configuration before touching storage", (t) => {
  const env = fixture(t);
  const child = spawnSync(process.execPath, ["dist/cli.js", "serve"], {
    cwd,
    env: { ...env, DOTLOCKER_RELEASE_EVIDENCE: "private fixture" },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ok(child.status !== null && child.status > 0);
  assert.match(child.stderr, /DOTLOCKER_CONFIG_INVALID/);
  assert.doesNotMatch(child.stdout + child.stderr, /private fixture/);
  assert.equal(existsSync(env.DOTLOCKER_DATA_DIR), false);
});

test("service rejects malformed PostgreSQL bindings without initializing SQLite", (t) => {
  const env = fixture(t);
  const child = spawnSync(process.execPath, ["dist/cli.js", "serve"], {
    cwd,
    env: { ...env, DOTLOCKER_DATABASE_URL: "file:///private-fixture" },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ok(child.status !== null && child.status > 0);
  assert.match(child.stderr, /DOTLOCKER_CONFIG_INVALID/);
  assert.doesNotMatch(child.stderr, /private-fixture/);
  assert.equal(existsSync(join(env.DOTLOCKER_DATA_DIR, "pluto.db")), false);
});

test("retention preview requires existing storage and reports counts without changing metadata", async (t) => {
  const env = fixture(t);
  const run = (...args) =>
    spawnSync(process.execPath, ["dist/cli.js", "retention-preview", ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 5000,
    });
  const absent = run();
  assert.ok(absent.status !== null && absent.status > 0);
  assert.equal(existsSync(env.DOTLOCKER_DATA_DIR), false);
  const { FileStore, openDb, createOrg } = await import("../packages/libs/server/dist/index.js");
  const files = new FileStore({ root: join(env.DOTLOCKER_DATA_DIR, "files") });
  const hash = files.writeBlob(Buffer.from("fixture"));
  const db = openDb(join(env.DOTLOCKER_DATA_DIR, "pluto.db"));
  try {
    createOrg(db, "private-namespace");
    const before = db.pragma("data_version", { simple: true });
    const result = run("--grace-days", "14");
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.previewOnly, true);
    assert.equal(report.graceDays, 14);
    assert.equal(report.untracked.count, 1);
    assert.equal(result.stdout.includes(hash), false);
    assert.doesNotMatch(result.stdout + result.stderr, /private-namespace|fixture/);
    assert.equal(run("--grace-days", "0").status > 0, true);
    assert.equal(db.pragma("data_version", { simple: true }), before);
  } finally {
    db.close();
  }
});

test("worker cannot claim events without a private operator destination policy", (t) => {
  const env = fixture(t);
  const child = spawnSync(process.execPath, ["dist/cli.js", "webhook-worker"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ok(child.status !== null && child.status > 0);
  assert.match(child.stderr, /DOTLOCKER_CONFIG_INVALID/);
  assert.equal(existsSync(join(env.DOTLOCKER_DATA_DIR, "pluto.db")), false);
});

test("managed launcher fails closed before creating local storage without durable bindings", (t) => {
  const env = fixture(t);
  const child = spawnSync(process.execPath, [join(root, "scripts/workflow/sandblocks-start.mjs")], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /check managed storage/);
  assert.equal(existsSync(env.DOTLOCKER_DATA_DIR), false);
});

test("development requires isolated stores before touching the filesystem", (t) => {
  const env = {
    ...fixture(t),
    SANDBLOCKS_DEVELOPMENT: "true",
    SANDBLOCKS_SERVICE_ID: "dotlocker",
    SANDBLOCKS_RUNTIME: "dev",
    DOTLOCKER_DATABASE_URL:
      "postgresql://dotlocker_dev_api:fixture@127.0.0.1:1/dotlocker_dev?sslmode=verify-full",
    DOTLOCKER_S3_ENDPOINT: "https://objects.invalid",
    DOTLOCKER_S3_BUCKET: "dotlocker-dev",
    DOTLOCKER_S3_ACCESS_KEY: "key-fixture",
    DOTLOCKER_S3_SECRET_KEY: "secret-fixture",
  };
  const run = (overrides, launcher = "development-start.mjs") => {
    const script = join(root, "scripts/workflow", launcher);
    const child = spawnSync(process.execPath, [script], {
      cwd,
      env: { ...env, ...overrides },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.ok(child.status !== null && child.status > 0);
    assert.doesNotMatch(
      child.stdout + child.stderr,
      /fixture|objects\.invalid|postgresql:|listening/i,
    );
  };
  for (const overrides of [
    { DOTLOCKER_DATABASE_URL: "" },
    { DOTLOCKER_S3_SECRET_KEY: "" },
    { DOTLOCKER_S3_BUCKET: "dotlocker-preview" },
    { SANDBLOCKS_RUNTIME: "prod" },
  ]) {
    run(overrides);
    assert.equal(existsSync(env.DOTLOCKER_DATA_DIR), false);
  }
  // A stale preview command must not bypass the development admission checks.
  run({}, "sandblocks-start.mjs");
  assert.equal(existsSync(env.DOTLOCKER_DATA_DIR), false);
  // Admitted but unreachable PostgreSQL must not fall back to SQLite or disk objects.
  run({});
  assert.equal(existsSync(env.DOTLOCKER_DATA_DIR), true);
  for (const name of ["pluto.db", "files"])
    assert.equal(existsSync(join(env.DOTLOCKER_DATA_DIR, name)), false);
});

test("development initializer rejects service credentials and unconfirmed runs", (t) => {
  const script = join(root, "scripts/workflow/initialize-development.mjs");
  const url =
    "postgresql://dotlocker_dev_api:fixture@127.0.0.1:1/dotlocker_dev?sslmode=verify-full";
  for (const [args, extra] of [
    [[], {}],
    [["--confirm-empty-development"], { DOTLOCKER_DATABASE_URL: url }],
    [["--confirm-empty-development"], { DOTLOCKER_MIGRATION_DATABASE_URL: url }],
    [["--confirm-empty-development"], { SANDBLOCKS_RUNTIME: "dev" }],
  ]) {
    const child = spawnSync(process.execPath, [script, ...args], {
      cwd,
      env: {
        HOME: fixture(t).HOME,
        DOTLOCKER_MIGRATION_DATABASE_URL: url.replace("dev_api", "dev_owner"),
        ...extra,
      },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /initialization not confirmed/);
    assert.doesNotMatch(child.stdout + child.stderr, /fixture|dotlocker_dev|postgresql:/);
  }
});

test(
  "built service on isolated storage reports health separately from readiness and auth",
  { timeout: 20000 },
  async (t) => {
    const env = fixture(t);
    const child = spawn(process.execPath, ["dist/cli.js", "serve"], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const done = once(child, "exit");
    const lines = createInterface({ input: child.stdout });
    const deadline = setTimeout(() => child.kill("SIGKILL"), 15000);
    try {
      const server = await new Promise((resolve, reject) => {
        lines.on("line", (line) => {
          const match = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
          if (match) resolve(match[1]);
        });
        done.then(() => reject(new Error("service exited before listening")), reject);
      });
      const get = (path) =>
        fetch(new URL(path, server), { redirect: "error", signal: AbortSignal.timeout(3000) });
      assert.deepEqual(await (await get("/v1/ready")).json(), { ok: true });
      assert.equal((await get("/v1/files-meta/acme")).status, 401);
      const page = await get("/settings/api-keys");
      assert.equal(page.status, 200);
      assert.match(await page.text(), /\/webui\/assets\//);
      const health = spawnSync(process.execPath, [join(root, "tests/sandblocks.e2e.mjs")], {
        cwd,
        env: { SANDBLOCKS_SERVICE_DOTLOCKER_URL: server },
        timeout: 5000,
      });
      assert.equal(health.status, 0, "isolated Sandblocks health contract failed");
      const files = join(env.DOTLOCKER_DATA_DIR, "files");
      renameSync(files, `${files}-offline`);
      assert.equal((await get("/v1/ready")).status, 503);
      assert.equal((await get("/v1/health")).status, 200);
      renameSync(`${files}-offline`, files);
      assert.equal((await get("/v1/ready")).status, 200);
    } finally {
      lines.close();
      child.kill();
      await done;
      clearTimeout(deadline);
    }
  },
);
