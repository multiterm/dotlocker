import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  assertPostgresSchema,
  authMutations,
  initializeDevelopmentPostgres,
  migratePostgres,
  operationsStore,
  PostgresMetadataStore,
  S3ObjectStore,
} from "../packages/libs/server/dist/index.js";
import { exerciseMetadata, exerciseMisboundHead } from "../tests/fixtures/metadata-contract.mjs";
import { exerciseRetention } from "../tests/fixtures/retention-contract.mjs";
import { exerciseOperations } from "../tests/fixtures/operations-contract.mjs";

// Never accept a caller's database, bucket, endpoint, credentials or Docker context.
// Only start installed local executables with a private, disposable data directory.
const fromServer = createRequire(new URL("../packages/libs/server/package.json", import.meta.url));
const environment = (root) => ({ PATH: process.env.PATH, HOME: root, LC_ALL: "C" });
const secret = () => randomBytes(24).toString("hex");
function available(name) {
  return process.env.PATH.split(delimiter).some((dir) => {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

async function service(command, args, cwd, extra, ready, exercise) {
  const child = spawn(command, args, {
    cwd,
    stdio: "ignore",
    env: { ...environment(cwd), ...extra },
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  try {
    const deadline = Date.now() + 20000;
    while (true) {
      if (child.exitCode !== null || child.signalCode || Date.now() >= deadline)
        throw new Error("Fixture did not start");
      if (await ready()) break;
      await delay(100);
    }
    await exercise();
  } finally {
    child.kill(command === "postgres" ? "SIGINT" : "SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    await closed;
    clearTimeout(timeout);
  }
}

async function exerciseDevelopmentSchema(sql, connect) {
  const refusal = /Expected an empty development database/;
  await assert.rejects(initializeDevelopmentPostgres(sql), refusal);
  const ownerPassword = secret();
  const apiPassword = secret();
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('fixture.owner', ${ownerPassword}, true),
                    set_config('fixture.api', ${apiPassword}, true)`;
    await tx`DO $$ BEGIN
      EXECUTE format('CREATE ROLE dotlocker_dev_owner LOGIN PASSWORD %L', current_setting('fixture.owner'));
      EXECUTE format('CREATE ROLE dotlocker_dev_api LOGIN PASSWORD %L', current_setting('fixture.api'));
    END $$`;
  });
  await sql`CREATE DATABASE dotlocker_dev OWNER dotlocker_dev_owner`;
  await sql`REVOKE ALL ON DATABASE dotlocker_dev FROM PUBLIC`;
  await sql`GRANT CONNECT ON DATABASE dotlocker_dev TO dotlocker_dev_api`;
  const owner = connect("dotlocker_dev", "dotlocker_dev_owner", ownerPassword);
  const api = connect("dotlocker_dev", "dotlocker_dev_api", apiPassword);
  try {
    await owner`REVOKE CREATE ON SCHEMA public FROM PUBLIC`;
    await assert.rejects(initializeDevelopmentPostgres(api), refusal);
    await owner`CREATE TABLE prior_data (id int)`;
    await assert.rejects(initializeDevelopmentPostgres(owner), refusal);
    const [before] = await owner`SELECT to_regclass('public.orgs') AS orgs`;
    assert.equal(before.orgs, null);
    await owner`DROP TABLE prior_data`;
    await initializeDevelopmentPostgres(owner);
    await assert.rejects(initializeDevelopmentPostgres(owner), refusal);
    const development = { development: true };
    await assert.rejects(assertPostgresSchema(owner, development));
    await assert.rejects(assertPostgresSchema(api, development));
    await owner`GRANT USAGE ON SCHEMA public TO dotlocker_dev_api`;
    await owner`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dotlocker_dev_api`;
    await owner`GRANT USAGE ON SEQUENCE public.audit_id_seq TO dotlocker_dev_api`;
    await assertPostgresSchema(api, development);
    await assert.rejects(api`CREATE TABLE must_not_exist (id int)`, { code: "42501" });
    await owner`GRANT CREATE ON SCHEMA public TO dotlocker_dev_api`;
    await assert.rejects(assertPostgresSchema(api, development));
    await owner`REVOKE CREATE ON SCHEMA public FROM dotlocker_dev_api`;
    await sql`GRANT dotlocker_dev_owner TO dotlocker_dev_api`;
    await assert.rejects(assertPostgresSchema(api, development));
    await sql`REVOKE dotlocker_dev_owner FROM dotlocker_dev_api`;
    await assertPostgresSchema(api, development);
    await operationsStore({ sql: api }).record({
      org: "-",
      tokenId: null,
      ip: null,
      action: "auth_fail",
      path: "/v1/me",
      status: 401,
    });
    const [row] = await owner`SELECT count(*)::int AS count FROM audit WHERE status = 401`;
    assert.equal(row.count, 1);
  } finally {
    await Promise.all([owner, api].map((client) => client.end({ timeout: 1 })));
  }
}

async function postgresFixture(root) {
  const postgres = fromServer("postgres");
  const data = join(root, "data");
  const pwfile = join(root, "initial-password");
  const password = secret();
  writeFileSync(pwfile, password + "\n", { flag: "wx", mode: 0o600 });
  const init = spawnSync(
    "initdb",
    [
      "-D",
      data,
      "--username=fixture",
      "--auth-local=scram-sha-256",
      "--auth-host=reject",
      `--pwfile=${pwfile}`,
      "--encoding=UTF8",
    ],
    {
      cwd: root,
      env: environment(root),
      stdio: "ignore",
      timeout: 30000,
    },
  );
  rmSync(pwfile);
  assert.equal(init.status, 0, "Disposable initdb failed");
  const connect = (database = "postgres", username = "fixture", pass = password) =>
    postgres({
      host: root,
      port: 5432,
      database,
      username,
      password: pass,
      max: 1,
      connect_timeout: 2,
      onnotice: () => {},
    });
  const sql = connect();
  const peer = connect();
  try {
    // Only a Unix socket in the private directory; no TCP listener.
    await service(
      "postgres",
      ["-D", data, "-h", "", "-k", root],
      root,
      {},
      async () => {
        try {
          await sql`SELECT 1`;
          return true;
        } catch {
          return false;
        }
      },
      async () => {
        await exerciseDevelopmentSchema(sql, connect);
        await assert.rejects(assertPostgresSchema(sql));
        // Force a mid-migration failure; no earlier DDL may survive the transaction.
        await sql`CREATE TABLE runtime_versions (incompatible integer)`;
        await assert.rejects(migratePostgres(sql));
        const [state] = await sql`SELECT to_regclass('public.orgs') AS orgs`;
        assert.equal(state.orgs, null);
        await sql`DROP TABLE runtime_versions`;
        await migratePostgres(sql);
        await assertPostgresSchema(sql);
        await sql`INSERT INTO orgs (name, created_at) VALUES ('acme',1), ('beta',1)`;
        await sql`ALTER TABLE webhook_deliveries DROP COLUMN lease_id`;
        await assert.rejects(assertPostgresSchema(sql));
        await sql`DROP TABLE runtime_uploads`;
        await sql`ALTER TABLE runtime_versions DROP COLUMN restored_from`;
        await sql`ALTER TABLE public_files DROP COLUMN sha256`;
        await assert.rejects(assertPostgresSchema(sql));
        await migratePostgres(sql);
        await assertPostgresSchema(sql);
        await exerciseRetention({ sql }, new PostgresMetadataStore(peer));
        const restored = await exerciseMetadata(
          new PostgresMetadataStore(sql),
          new PostgresMetadataStore(peer),
        );
        await exerciseMisboundHead(new PostgresMetadataStore(peer), async (hash) => {
          await sql`INSERT INTO runtime_heads (org,repo,runtime,version_hash) VALUES ('acme','consumer','prod',${hash})`;
        });
        const { id, deliveryId } = await exerciseOperations({ sql }, { sql: peer });
        const actor = { org: "acme", tokenId: "fixture", ip: null };
        const operations = operationsStore({ sql });
        const writes = authMutations({ sql });
        const email = "fixture@example.test";
        const audit = { ...actor, status: 200, path: "fixture" };
        const user = await writes.createUser(
          { email, password: secret(), verified: true },
          { ...audit, action: "user" },
        );
        assert.equal(user.email, email);
        await operations.update(actor, id, { events: ["version", "grant", "token"] });
        const prior = await operations.recent("acme", 100);
        await sql`ALTER TABLE webhook_deliveries ADD CONSTRAINT interrupt CHECK (event NOT IN ('version','grant','token')) NOT VALID`;
        await assert.rejects(
          writes.grantRepo(
            { email, org: actor.org, repo: "app", access: "write" },
            { ...audit, action: "grant" },
          ),
        );
        await assert.rejects(
          writes.mintToken(
            { org: actor.org, userEmail: email, scopes: [{ path: "acme/app/**", access: "read" }] },
            () => ({ ...audit, action: "token" }),
          ),
        );
        const [remaining] =
          await peer`SELECT (SELECT count(*)::int FROM auth_tokens) AS tokens, (SELECT count(*)::int FROM repo_grants) AS grants`;
        assert.equal(remaining.tokens, 0);
        assert.equal(remaining.grants, 0);
        await assert.rejects(
          operations.record({ ...actor, action: "version", path: "acme/portal/dev", status: 201 }),
        );
        const writer = new PostgresMetadataStore(sql);
        const scope = { org: actor.org, repo: "portal", runtime: "atomic" };
        await assert.rejects(
          writer.commitVersion(
            { ...scope, expectedParentHash: null, createdBy: null, files: [] },
            { ...actor, action: "version", path: "acme/portal/atomic", status: 201 },
          ),
        );
        assert.equal(await writer.head(actor.org, scope.repo, scope.runtime), null);
        assert.deepEqual(await operations.recent("acme", 100), prior);
        await sql`ALTER TABLE webhook_deliveries DROP CONSTRAINT interrupt`;
        await writes.grantRepo(
          { email, org: actor.org, repo: "app", access: "write" },
          { ...audit, action: "grant" },
        );
        const issued = await writes.mintToken(
          { org: actor.org, userEmail: email, scopes: [{ path: "acme/app/**", access: "write" }] },
          () => ({ ...audit, action: "token" }),
        );
        const [result] =
          await peer`SELECT user_email FROM auth_tokens WHERE id=${issued.record.id}`;
        assert.equal(result.user_email, email);
        const reopened = connect();
        try {
          const persisted = operationsStore({ sql: reopened });
          const history = await persisted.deliveries("acme", id);
          const delivery = history.find((row) => row.id === deliveryId);
          assert.deepEqual(
            history
              .filter((row) => row.status === "pending")
              .map((row) => row.event)
              .sort(),
            ["grant", "token"],
          );
          assert.equal(delivery.id, deliveryId);
          assert.equal(delivery.status, "delivered");
          await persisted.remove(actor, id);
          assert.deepEqual(await operations.list("acme"), []);
          assert.deepEqual(
            await new PostgresMetadataStore(reopened).head("acme", "portal", "preview"),
            restored,
          );
        } finally {
          await reopened.end({ timeout: 1 });
        }
      },
    );
  } finally {
    await Promise.all([sql, peer].map((client) => client.end({ timeout: 1 })));
  }
}

async function minioFixture(root, runTests) {
  const { S3Client, CreateBucketCommand } = fromServer("@aws-sdk/client-s3");
  const socket = createServer();
  await new Promise((resolve, reject) =>
    socket.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const address = `127.0.0.1:${socket.address().port}`;
  await new Promise((resolve) => socket.close(resolve));
  const endpoint = `http://${address}`;
  const bucket = `dotlocker-fixture-${randomBytes(8).toString("hex")}`;
  const accessKeyId = secret().slice(0, 20);
  const secretAccessKey = secret();
  await service(
    "minio",
    ["server", "--address", address, join(root, "objects")],
    root,
    {
      MINIO_ROOT_USER: accessKeyId,
      MINIO_ROOT_PASSWORD: secretAccessKey,
      MINIO_BROWSER: "off",
      MINIO_UPDATE: "off",
      MINIO_CALLHOME_ENABLE: "off",
    },
    async () => {
      try {
        const response = await fetch(`${endpoint}/minio/health/ready`, {
          signal: AbortSignal.timeout(500),
          redirect: "error",
        });
        return response.ok;
      } catch {
        return false;
      }
    },
    async () => {
      const client = new S3Client({
        region: "us-east-1",
        endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId, secretAccessKey },
      });
      try {
        const store = new S3ObjectStore({
          endpoint,
          bucket,
          accessKeyId,
          secretAccessKey,
          region: "us-east-1",
        });
        await assert.rejects(store.ready());
        await client.send(new CreateBucketCommand({ Bucket: bucket }), {
          abortSignal: AbortSignal.timeout(5000),
        });
        await store.ready();
        runTests({
          DOTLOCKER_TEST_S3_ENDPOINT: endpoint,
          DOTLOCKER_TEST_S3_BUCKET: bucket,
          DOTLOCKER_TEST_S3_ACCESS_KEY: accessKeyId,
          DOTLOCKER_TEST_S3_SECRET_KEY: secretAccessKey,
          DOTLOCKER_TEST_S3_REGION: "us-east-1",
        });
      } finally {
        client.destroy();
      }
    },
  );
}

export async function storageFixtures(runS3) {
  const failures = [];
  for (const [label, commands, exercise] of [
    ["PostgreSQL", ["initdb", "postgres"], postgresFixture],
    ["S3", ["minio"], minioFixture],
  ]) {
    const missing = commands.filter((name) => !available(name));
    if (missing.length) {
      failures.push(`${label}: missing local ${missing.join(", ")}`);
      continue;
    }
    const root = mkdtempSync(join(tmpdir(), "dotlocker-fixture-"));
    try {
      await exercise(root, runS3);
      console.log(`${label}: disposable storage contract passed`);
    } catch {
      failures.push(`${label}: disposable fixture or contract failed`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  if (failures.length) throw new Error(failures.join("; "));
}
