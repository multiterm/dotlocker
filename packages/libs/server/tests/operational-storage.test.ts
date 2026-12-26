import { mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type postgres from "postgres";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  buildServer,
  createOrg,
  createUser,
  createWebhook,
  FileStore,
  grantOrgAdmin,
  listWebhookDeliveries,
  listWebhooks,
  mintToken,
  openDb,
  openServiceDb,
  recentAudit,
  recordAudit,
  type DB,
} from "../src/index.js";
import { postgresAuthStore, sqliteAuthStore } from "../src/auth-store.js";
import * as pg from "../src/db/postgres.js";

const org = "acme";
const email = "admin@example.test";
const hook = { org, name: "publish", url: "https://example.test/events", events: ["put"] };
const entry = {
  org,
  tokenId: "actor",
  action: "put",
  path: "acme/app/dev/a",
  status: 204,
  ip: null,
} as const;
let root: string;
let file: string;
let db: DB;
let store: FileStore;
let app: FastifyInstance | undefined;
let post: ReturnType<typeof vi.fn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dotlocker-operations-"));
  file = join(root, "fixture.db");
  db = openDb(file);
  store = new FileStore({ root: join(root, "files") });
  createOrg(db, org);
  createOrg(db, "beta");
  post = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", post);
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

function adminToken(session = true, expiresAt?: number) {
  createUser(db, { email, verified: true, password: "test-only-placeholder" });
  grantOrgAdmin(db, email, org);
  grantOrgAdmin(db, email, "beta");
  const { plaintext } = mintToken(db, {
    userEmail: email,
    org,
    expiresAt,
    scopes: [{ path: session ? "acme/_session" : "acme/app/**", access: "read" }],
  });
  return { authorization: `Bearer ${plaintext}` };
}

it("projects credential scopes without adapter fields and rejects inconsistent organizations", async () => {
  const headers = adminToken();
  const { record } = mintToken(db, { org, scopes: [{ path: "acme/app/**", access: "read" }] });
  app = await buildServer({ db, store });
  const list = () => app!.inject({ url: "/v1/tokens", headers });
  const replaceScope = (path: string) =>
    db
      .prepare("UPDATE tokens SET scopes = ? WHERE id = ?")
      .run(JSON.stringify([{ path, access: "read", adapterOnly: "private fixture" }]), record.id);
  replaceScope("acme/app/**");
  const valid = await list();
  expect(valid.statusCode).toBe(200);
  expect(valid.json().tokens).toEqual([record]);
  replaceScope("beta/app/**");
  const invalid = await list();
  expect(invalid.statusCode).toBe(409);
  expect(invalid.body).not.toMatch(/beta|private fixture|adapterOnly/);
});

it("rolls the audit row and every matching delivery back together on enqueue failure", async () => {
  createWebhook(db, hook);
  createWebhook(db, hook);
  db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON webhook_deliveries
    WHEN (SELECT count(*) FROM webhook_deliveries) > 0 BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  expect(() => recordAudit(db, entry)).toThrow(/interrupted/);
  await Promise.resolve();
  expect(recentAudit(db, org)).toEqual([]);
  expect(db.prepare("SELECT count(*) FROM webhook_deliveries").pluck().get()).toBe(0);
  expect(post).not.toHaveBeenCalled();
});

it("keeps events pending across a restart without sending from the API process", async () => {
  const { webhook } = createWebhook(db, hook);
  const other = createWebhook(db, { ...hook, org: "beta" }).webhook;
  recordAudit(db, entry);
  await Promise.resolve();
  expect(post).not.toHaveBeenCalled();
  db.close();
  db = openServiceDb(file);
  expect(listWebhookDeliveries(db, org, webhook.id)).toMatchObject([
    { event: "put", status: "pending" },
  ]);
  expect(listWebhookDeliveries(db, "beta", other.id)).toEqual([]);
  expect(recentAudit(db, org)).toMatchObject([entry]);
});

it.each([
  ["/v1/webhooks", hook],
  ["/v1/tokens", { scopes: [{ path: "acme/app/**", access: "read" }] }],
  ["/v1/grants/runtime", { org, email, repo: "app", runtime: "dev", access: "write" }],
  ["/v1/orgs", { name: "fresh" }],
  ["/v1/orgs", { name: "logout" }],
  ["/v1/auth/switch-org", { org: "beta" }],
] as const)(
  "rolls back %s and pending deliveries if authorization expires during the transaction",
  async (url, payload) => {
    const expiresAt = Date.now() + 60_000;
    const headers = adminToken(true, expiresAt);
    const { webhook } = createWebhook(db, { ...hook, events: ["*"] });
    db.function("expire_actor", () => {
      vi.spyOn(Date, "now").mockReturnValue(expiresAt);
      return 1;
    });
    db.exec("CREATE TRIGGER expire AFTER INSERT ON audit BEGIN SELECT expire_actor(); END");
    app = await buildServer({ db, store });
    const response = await app.inject({ method: "POST", url, headers, payload });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "PLUTO_TOKEN_EXPIRED" });
    expect(listWebhooks(db, org)).toHaveLength(1);
    expect(listWebhookDeliveries(db, org, webhook.id)).toHaveLength(0);
    expect(recentAudit(db, org)).toHaveLength(0);
    const auth = sqliteAuthStore(db);
    expect(await auth.listTokens(org)).toHaveLength(1);
    expect(await auth.listOrgGrants(org)).toHaveLength(1);
    expect(await auth.accessibleOrgs(email)).toEqual(["acme", "beta"]);
  },
);

it("does not lose the one-time signing secret by committing creation without its audit", async () => {
  const headers = adminToken();
  db.exec(
    `CREATE TRIGGER interrupt BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'private failure'); END`,
  );
  app = await buildServer({ db, store });
  const response = await app.inject({
    method: "POST",
    url: "/v1/webhooks",
    headers,
    payload: hook,
  });
  expect(response.statusCode).toBe(500);
  expect(response.json()).toEqual({ error: "PLUTO_INTERNAL" });
  expect(listWebhooks(db, org)).toEqual([]);
});

it("does not leave an issued key, grant or new principal after the outbox rejects an event", async () => {
  const headers = adminToken();
  const { webhook } = createWebhook(db, { ...hook, events: ["*"] });
  db.exec(
    `CREATE TRIGGER interrupt BEFORE INSERT ON webhook_deliveries BEGIN SELECT RAISE(ABORT, 'interrupted'); END`,
  );
  app = await buildServer({ db, store });
  for (const [url, payload] of [
    ["/v1/tokens", { scopes: [{ path: "acme/app/**", access: "read" }] }],
    ["/v1/grants/repo", { email, org, repo: "app", access: "write", confirmBroadWrite: true }],
    ["/v1/users", { email: "other@example.test" }],
    ["/v1/orgs", { name: "fresh" }],
  ] as const) {
    const response = await app.inject({ method: "POST", url, headers, payload });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "PLUTO_INTERNAL" });
  }
  expect(recentAudit(db, org)).toEqual([]);
  expect(listWebhookDeliveries(db, org, webhook.id)).toEqual([]);
  const auth = sqliteAuthStore(db);
  expect(await auth.listTokens(org)).toHaveLength(1);
  expect(await auth.listOrgGrants(org)).toHaveLength(1);
  expect(await auth.accessibleOrgs(email)).toEqual(["acme", "beta"]);
  expect(db.prepare("SELECT count(*) FROM users").pluck().get()).toBe(1);
});

it("requires deliberate broad writes on issue and edit, even for an admin", async () => {
  const headers = adminToken();
  app = await buildServer({ db, store });
  const send = (path: string, confirmBroadWrite: unknown, id?: string) =>
    app!.inject({
      method: id ? "PATCH" : "POST",
      url: id ? `/v1/tokens/${id}` : "/v1/tokens",
      headers,
      payload: { scopes: [{ path, access: "write" }], confirmBroadWrite },
    });
  for (const path of ["acme/**", "acme/app/**", "acme/*/dev/**", "acme/app/*/**"]) {
    for (const confirmation of [undefined, false, "true"])
      expect((await send(path, confirmation)).statusCode).toBe(400);
  }
  const auth = sqliteAuthStore(db);
  expect(await auth.listTokens(org)).toHaveLength(1);
  const issued = await send("acme/app/dev/**", undefined);
  expect(issued.statusCode).toBe(200);
  const id = issued.json().record.id;
  expect((await send("acme/**", undefined, id)).statusCode).toBe(400);
  expect((await auth.listTokens(org)).find((t) => t.id === id)?.scopes).toEqual([
    { path: "acme/app/dev/**", access: "write" },
  ]);
  expect((await send("acme/**", true, id)).statusCode).toBe(200);
  expect((await send("acme/app/**", true)).statusCode).toBe(200);
});

it("does not let a literal underscore runtime or repository stand in for wildcard authority", async () => {
  const headers = adminToken();
  const auth = sqliteAuthStore(db);
  await auth.revokeGrant({ email, org });
  await auth.grantRuntime({ email, org, repo: "app", runtime: "_", access: "read" });
  await auth.grantRepo({ email, org, repo: "_", access: "write" });
  app = await buildServer({ db, store });
  for (const scope of [
    { path: "acme/app/**", access: "read" },
    { path: "acme/**", access: "write" },
  ]) {
    const res = await app.inject({
      method: "POST",
      url: "/v1/tokens",
      headers,
      payload: { scopes: [scope], confirmBroadWrite: true },
    });
    expect(res.statusCode).toBe(403);
  }
  expect(await auth.listTokens(org)).toHaveLength(1);
});

it("reviews broad local grants and refuses to drop a narrower selector", async () => {
  const headers = adminToken();
  const user = "owner@example.test";
  createUser(db, { email: user, verified: true, password: "test-only-placeholder" });
  app = await buildServer({ db, store });
  const send = (level: string, fields: object) =>
    app!.inject({
      method: "POST",
      url: `/v1/grants/${level}`,
      headers,
      payload: { email: user, org, ...fields },
    });
  for (const confirmBroadWrite of [undefined, false, "true"]) {
    expect((await send("org-admin", { confirmBroadWrite })).statusCode).toBe(400);
    for (const access of ["admin", "write"])
      expect((await send("repo", { repo: "app", access, confirmBroadWrite })).statusCode).toBe(400);
  }
  expect((await send("repo", { repo: "app", runtime: "dev", access: "read" })).statusCode).toBe(
    400,
  );
  expect((await send("org-admin", { repo: "app", confirmBroadWrite: true })).statusCode).toBe(400);
  expect(await sqliteAuthStore(db).listUserGrants(user, org)).toEqual([]);
  expect((await send("runtime", { repo: "app", runtime: "dev", access: "write" })).statusCode).toBe(
    200,
  );
  expect(
    (await send("repo", { repo: "app", access: "write", confirmBroadWrite: true })).statusCode,
  ).toBe(200);
  expect((await send("org-admin", { confirmBroadWrite: true })).statusCode).toBe(200);
});

it("never converts keys to sessions or edits another user's key above their current grants", async () => {
  const headers = adminToken();
  const owner = "owner@example.test";
  createUser(db, { email: owner, verified: true, password: "test-only-placeholder" });
  const auth = sqliteAuthStore(db);
  await auth.grantRuntime({ email: owner, org, repo: "app", runtime: "dev", access: "read" });
  const scopes = [{ path: "acme/app/dev/**", access: "read" as const }];
  const { record } = mintToken(db, { org, userEmail: owner, scopes });
  app = await buildServer({ db, store });
  const patch = (path: string, access: string) =>
    app!.inject({
      method: "PATCH",
      url: `/v1/tokens/${record.id}`,
      headers,
      payload: { scopes: [{ path, access }], confirmBroadWrite: true },
    });
  for (const [path, access] of [
    ["acme/_session", "read"],
    ["acme/app/dev/**", "write"],
    ["acme/app/**", "read"],
  ])
    expect((await patch(path, access)).statusCode).toBe(403);
  expect((await auth.listTokens(org)).find((row) => row.id === record.id)?.scopes).toEqual(scopes);
  expect((await patch("acme/app/dev/notes", "read")).statusCode).toBe(200);
});

it("does not switch a session or change an existing grant or key on an audit error", async () => {
  const headers = adminToken();
  const auth = sqliteAuthStore(db);
  const scopes = [{ path: "acme/app/**", access: "read" as const }];
  const { record } = await auth.mintToken({ org, scopes, userEmail: email });
  const grant = { email, org, repo: "app", runtime: "dev", access: "write" as const };
  await auth.grantRuntime(grant);
  db.exec(
    `CREATE TRIGGER interrupt BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'interrupted'); END`,
  );
  app = await buildServer({ db, store });
  const url = `/v1/tokens/${record.id}`;
  for (const request of [
    {
      method: "PATCH",
      url,
      payload: { scopes: [{ path: "acme/app/**", access: "write" }], confirmBroadWrite: true },
    },
    { method: "DELETE", url },
    { method: "DELETE", url: "/v1/grants", payload: grant },
    { method: "POST", url: "/v1/auth/switch-org", payload: { org: "beta" } },
  ] as const) {
    expect((await app.inject({ ...request, headers })).statusCode).toBe(500);
  }
  expect(await auth.listTokens("beta")).toHaveLength(0);
  expect((await auth.listTokens(org)).find((t) => t.id === record.id)).toEqual(record);
  expect(await auth.listOrgGrants(org)).toContainEqual(expect.objectContaining(grant));
});

it("does not let a session in one org read another org's log or endpoint history", async () => {
  const headers = adminToken();
  const { webhook } = createWebhook(db, { ...hook, org: "beta" });
  app = await buildServer({ db, store });
  expect((await app.inject({ url: "/v1/audit/beta", headers })).statusCode).toBe(403);
  expect(
    (await app.inject({ url: `/v1/webhooks/${webhook.id}/deliveries`, headers })).statusCode,
  ).toBe(404);
  expect(
    (await app.inject({ method: "DELETE", url: `/v1/webhooks/${webhook.id}`, headers })).statusCode,
  ).toBe(404);
  expect(listWebhooks(db, "beta")).toHaveLength(1);
});

it("compares storage paths with the published projection, not pending additions or tombstones", async () => {
  const headers = adminToken();
  app = await buildServer({ db, store });
  const prefix = "acme/app/dev";
  const write = async (name: string) => {
    const result = await app!.inject({
      method: "PUT",
      url: `/v1/files/${prefix}/${name}`,
      headers: { ...headers, "content-type": "application/octet-stream" },
      payload: Buffer.from("fixture"),
    });
    expect(result.statusCode).toBe(204);
  };
  await write("published");
  const result = await app.inject({
    method: "POST",
    url: `/v1/runtimes/${prefix}/versions`,
    headers,
    payload: {
      source: "draft",
      expectedParentHash: null,
      files: [
        {
          path: "published",
          size: 7,
          sha256: createHash("sha256").update("fixture").digest("hex"),
        },
      ],
    },
  });
  expect(result.statusCode).toBe(201);
  await write("unpublished");
  expect(
    (await app.inject({ method: "DELETE", url: `/v1/files/${prefix}/published`, headers }))
      .statusCode,
  ).toBe(204);
  const status = async () => (await app!.inject({ url: "/v1/operations/storage", headers })).json();
  expect(await status()).toMatchObject({ files: 1, bytes: 7, missing: [], orphaned: [] });
  store.delete(`${prefix}/published`);
  store.write(`${prefix}/extra`, Buffer.from("synthetic"));
  store.write("beta/app/dev/hidden", Buffer.from("synthetic"));
  expect(await status()).toMatchObject({
    org,
    missing: [`${prefix}/published`],
    orphaned: [`${prefix}/extra`],
  });
});

it("does not promote a limited user key to an audit or webhook administrator", async () => {
  const headers = adminToken(false);
  app = await buildServer({ db, store });
  for (const url of ["/v1/audit/acme", "/v1/webhooks", "/v1/operations/storage", "/v1/tokens"]) {
    expect((await app.inject({ url, headers })).statusCode).toBe(403);
  }
  expect(
    (await app.inject({ method: "POST", url: "/v1/auth/switch-org", headers, payload: { org } }))
      .statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/v1/tokens",
        headers,
        payload: { scopes: [{ path: "acme/_session", access: "read" }] },
      })
    ).statusCode,
  ).toBe(403);
});

it("keeps write-only grants independent from reads in both auth adapters", async () => {
  const sqlite = sqliteAuthStore(db);
  await sqlite.createUser({ email, password: "synthetic-fixture-password", verified: true });
  await sqlite.grantRuntime({ email, org, repo: "app", runtime: "dev", access: "write" });
  const { client } = bindPostgres((query) =>
    query.includes("FROM runtime_grants") ? [{ access: "write" }] : [],
  );
  for (const auth of [sqlite, postgresAuthStore(client)]) {
    expect(await auth.authorizeGrant(email, entry.path, "write")).toBe(true);
    expect(await auth.authorizeGrant(email, entry.path, "read")).toBe(false);
  }
});

// A query recorder tests selection and awaiting, not PostgreSQL syntax or isolation.
// The real dialect and independent transactions belong to quality/storage.mjs.
function bindPostgres(answer: (query: string, values: unknown[]) => unknown = () => []) {
  vi.stubEnv("DOTLOCKER_DATABASE_URL", "postgres://fixture.invalid/isolated");
  const statements: string[] = [];
  const end = vi.fn(async () => {});
  const client = Object.assign(
    async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const query = parts.join("?").replace(/\s+/g, " ").trim();
      statements.push(query);
      return answer(query, values);
    },
    { end, begin: async (fn: (tx: unknown) => unknown) => fn(client) },
  ) as unknown as postgres.Sql;
  vi.spyOn(pg, "openPostgresDb").mockResolvedValue({ client, db: {} as pg.PgDB });
  return { client, statements, end };
}

it("probes only PostgreSQL and waits for its audit before returning a denial", async () => {
  const { statements, end } = bindPostgres((query, values) => {
    if (query.startsWith("INSERT INTO audit")) {
      if (values.some((v) => String(v).includes("private-query"))) throw Error("unredacted query");
      return Promise.reject(new Error("private fixture fault"));
    }
    return [];
  });
  db.close();
  app = await buildServer({ db, store });
  expect((await app.inject({ url: "/v1/ready" })).statusCode).toBe(200);
  const result = await app.inject({ url: "/v1/files/acme/app/dev/a?key=private-query" });
  expect(result.statusCode).toBe(500);
  expect(result.json()).toEqual({ error: "PLUTO_INTERNAL" });
  expect(statements.some((s) => s.startsWith("INSERT INTO audit"))).toBe(true);
  await app.close();
  expect(end).toHaveBeenCalledOnce();
});

it("writes auth failures without query material to the configured database, not local SQLite", async () => {
  let audited = false;
  const { statements } = bindPostgres((query, values) => {
    if (query.startsWith("INSERT INTO audit")) {
      audited = values.includes("auth_fail") && !JSON.stringify(values).includes("private-query");
    }
    return [];
  });
  app = await buildServer({ db, store });
  const result = await app.inject({ url: "/v1/files/acme/app/dev/a?key=private-query" });
  expect(result.statusCode).toBe(401);
  expect(recentAudit(db, "-")).toHaveLength(0);
  expect(audited).toBe(true);
  expect(statements.some((s) => s.includes("webhook_endpoints"))).toBe(false);
});

it("rejects a blank binding or injected SQLite override instead of splitting service state", async () => {
  vi.stubEnv("DOTLOCKER_DATABASE_URL", "");
  await expect(buildServer({ db, store })).rejects.toMatchObject({ code: "PLUTO_CONFIG_INVALID" });
  bindPostgres();
  await expect(buildServer({ db, store, authStore: sqliteAuthStore(db) })).rejects.toMatchObject({
    code: "PLUTO_CONFIG_INVALID",
  });
});

it("uses the PostgreSQL session and subscriptions for admin operations with no SQLite handle", async () => {
  const headers = adminToken();
  const token = db.prepare("SELECT * FROM tokens").get();
  db.close();
  const { statements } = bindPostgres((query, args) => {
    if (query.includes("FROM auth_tokens")) return [token];
    if (query.includes("FROM org_memberships")) return [{ role: "org_admin" }];
    if (query.startsWith("INSERT INTO webhook_endpoints")) {
      const [id, tenant, name, url, events] = args;
      return [
        {
          id,
          org: tenant,
          name,
          url,
          events,
          enabled: 1,
          created_at: "2",
          updated_at: "3",
          last_delivered_at: null,
          last_status: null,
        },
      ];
    }
    if (query.includes("FROM webhook_endpoints") && query.includes("enabled=1"))
      return [{ id: "fixture", events: '["webhook"]', url: hook.url }];
    if (query.includes("FROM audit"))
      return [{ ...entry, ts: "10", token_id: entry.tokenId, warning: null }];
    return [];
  });
  app = await buildServer({ store });
  const created = await app.inject({
    method: "POST",
    url: "/v1/webhooks",
    headers,
    payload: { ...hook, org: "beta" },
  });
  expect(created.statusCode).toBe(201);
  expect(created.json().webhook).toMatchObject({ org, createdAt: 2, updatedAt: 3 });
  expect(statements.some((s) => s.startsWith("INSERT INTO webhook_deliveries"))).toBe(true);
  const audit = await app.inject({ url: "/v1/audit/acme", headers });
  expect(audit.json()).toMatchObject({ audit: [{ ...entry, ts: 10 }] });
  expect(post).not.toHaveBeenCalled();
});

it("uses the PostgreSQL transaction handle for a grant and its rejected audit", async () => {
  const headers = adminToken();
  const token = db.prepare("SELECT * FROM tokens").get();
  const { client, statements } = bindPostgres((query) => {
    if (query.includes("FROM auth_tokens")) return [token];
    if (query.includes("FROM org_memberships")) return [{ role: "org_admin" }];
    if (query.startsWith("SELECT keyname_subject FROM users")) return [{ keyname_subject: null }];
    throw new Error("unexpected pool query");
  });
  const inside: string[] = [];
  const transaction = async (parts: TemplateStringsArray) => {
    const query = parts.join("?").trim();
    inside.push(query);
    if (query.includes("FROM users")) return [{ email }];
    if (query.includes("FROM orgs")) return [{ name: org }];
    if (query.startsWith("INSERT INTO audit")) throw new Error("private audit failure");
    return [];
  };
  client.begin = (async (fn: (tx: typeof transaction) => unknown) =>
    fn(transaction)) as typeof client.begin;
  app = await buildServer({ store });
  const result = await app.inject({
    method: "POST",
    url: "/v1/grants/repo",
    headers,
    payload: { email, repo: "app", access: "read" },
  });
  expect(result.statusCode).toBe(500);
  expect(result.json()).toEqual({ error: "PLUTO_INTERNAL" });
  expect(statements.some((query) => query.startsWith("INSERT"))).toBe(false);
  expect(inside.filter((query) => query.startsWith("INSERT"))).toEqual([
    expect.stringMatching(/^INSERT INTO repo_grants/),
    expect.stringMatching(/^INSERT INTO audit/),
  ]);
});

it("only resolves a preverified immutable PostgreSQL subject, without querying by email or writing a link", async () => {
  const { client, statements } = bindPostgres(() => []);
  const auth = postgresAuthStore(client);
  const identity = { email, subject: "usr_one", emailVerified: true };
  await expect(auth.resolveKeynameIdentity(identity)).rejects.toMatchObject({ status: 403 });
  await expect(auth.resolveKeynameIdentity({ ...identity, subject: email })).rejects.toMatchObject({
    status: 403,
  });
  expect(statements).toEqual([
    expect.stringMatching(
      /^SELECT .* FROM users WHERE keyname_subject=.* AND verified_at IS NOT NULL$/,
    ),
  ]);
});

it("rejects unverified users or unknown service bindings before inserting a PostgreSQL token", async () => {
  const { client, statements } = bindPostgres((query) => {
    if (query.includes("FROM orgs")) return [{ name: org }];
    if (query.includes("FROM users")) return [{ verified_at: null }];
    return [];
  });
  const auth = postgresAuthStore(client);
  const input = { org, scopes: [{ path: "acme/app/**", access: "read" as const }] };
  await expect(auth.mintToken({ ...input, userEmail: email })).rejects.toMatchObject({
    code: "PLUTO_EMAIL_UNVERIFIED",
  });
  await expect(auth.mintToken({ ...input, service: "unbound" })).rejects.toMatchObject({
    code: "PLUTO_NOT_FOUND",
  });
  expect(statements.some((query) => query.startsWith("INSERT"))).toBe(false);
});

it("uses the PostgreSQL authority for email verification, legacy MFA and service source policy", async () => {
  const { client } = bindPostgres((query) => {
    if (query.startsWith("UPDATE users"))
      return [{ email, verified_at: "12", created_at: "1", totp_enabled_at: "2" }];
    if (query.includes("FROM services"))
      return [
        {
          org,
          name: "api",
          allowed_sources: '["region:us"]',
          owner_email: null,
          created_at: "1",
          updated_at: "2",
        },
      ];
    if (query.includes("totp_secret"))
      return [{ totp_secret: Buffer.from("12345678901234567890").toString("base64url") }];
    return [];
  });
  const auth = postgresAuthStore(client);
  expect(await auth.verifyUserEmail(email)).toEqual({
    email,
    verifiedAt: 12,
    createdAt: 1,
    totpEnabledAt: 2,
  });
  expect(await auth.service(org, "api")).toMatchObject({
    allowedSources: ["region:us"],
    updatedAt: 2,
  });
  vi.spyOn(Date, "now").mockReturnValue(59_000);
  expect(await auth.verifyTotp(email, "287082")).toBe(true);
  expect(await auth.verifyTotp(email, "invalid")).toBe(false);
});
