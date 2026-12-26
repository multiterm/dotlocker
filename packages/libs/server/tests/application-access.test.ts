import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { treePreimage } from "@dotlocker/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  buildServer,
  createOrg,
  createUser,
  FileStore,
  grantOrgAdmin,
  grantRuntime,
  mintToken,
  openDb,
  recentAudit,
  upsertFileRecord,
  type DB,
} from "../src/index.js";
import {
  application,
  email,
  humanHeaders,
  mockAuthority,
  origin,
  proof,
  subject,
} from "./authority-fixture.js";

let db: DB, root: string, app: Awaited<ReturnType<typeof buildServer>>;
let authority: ReturnType<typeof mockAuthority>["authority"];
let fetcher: ReturnType<typeof mockAuthority>["fetcher"];
const login = () =>
  app.inject({
    method: "POST",
    url: "/v1/auth/keyname/session",
    headers: {
      ...humanHeaders,
      "x-tenancy-application": "another",
      "x-tenancy-application-token": "ignored",
      origin: "https://other.invalid",
    },
  });
async function signIn() {
  const res = await login();
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ org: "acme", orgs: ["acme"] });
  expect(res.json().expiresAt).toBeLessThanOrEqual(authority.token.expiresAt);
  return {
    ...humanHeaders,
    cookie: `auth_token=${res.cookies.find((c) => c.name === "auth_token")!.value}`,
  };
}
const head = "/v1/runtimes/acme/app/dev/head";

beforeEach(async () => {
  ({ authority, fetcher } = mockAuthority());
  root = mkdtempSync(join(tmpdir(), "dotlocker-access-"));
  db = openDb(":memory:");
  createUser(db, { email, password: "synthetic-only-credential", verified: true });
  db.prepare("UPDATE users SET keyname_subject = ? WHERE email = ?").run(subject, email);
  for (const org of ["acme", "beta"]) createOrg(db, org);
  grantRuntime(db, { email, org: "acme", repo: "app", runtime: "dev", access: "read" });
  grantOrgAdmin(db, email, "beta");
  app = await buildServer({ db, store: new FileStore({ root }) });
});
afterEach(async () => {
  await app?.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("intersects verified app membership, project decisions and local runtime policy", async () => {
  const headers = await signIn();
  const get = (url: string) => app.inject({ url, headers });
  expect((await get(head)).statusCode).toBe(200);
  const sent = fetcher.mock.calls.find(([url]) => url === origin + "/v2/authorize");
  expect(JSON.parse(String(sent?.[1].body))).toEqual({
    organizationId: "org-one",
    projectId: "project-one",
    service: "dotlocker",
    permission: "dotlocker:read",
    resource: { path: "acme/app/dev/**" },
  });
  expect((await get("/v1/runtimes/acme/app/prod/head")).statusCode).toBe(403);
  expect((await get("/v1/runtimes/acme/app/dev/write-policy")).statusCode).toBe(403);
  expect((await get("/v1/webhooks")).statusCode).toBe(403);
  const switched = await app.inject({
    method: "POST",
    url: "/v1/auth/switch-org",
    headers,
    payload: { org: "beta" },
  });
  expect(switched.statusCode).toBe(403);
  expect((await get("/v1/me")).json()).toMatchObject({ orgs: ["acme"], token: { org: "acme" } });
  authority.decision.allowed = false;
  expect((await get(head)).statusCode).toBe(403);
  expect((await get("/v1/files/acme/app/dev/config")).statusCode).toBe(403);
  authority.decision.allowed = true;
  authority.decision.expiresAt = Date.now() - 1;
  expect((await get(head)).statusCode).toBe(403);
});

it("withholds protected responses when a decision expires during storage I/O", async () => {
  const headers = await signIn();
  const store = new FileStore({ root });
  const path = "acme/app/dev/notes";
  const bytes = Buffer.from("fixture-only");
  store.writeBlob(bytes);
  upsertFileRecord(db, path, bytes, email);
  await app.close();
  app = await buildServer({ db, store });
  const read = store.readBlob.bind(store);
  vi.spyOn(store, "readBlob").mockImplementationOnce((hash) => {
    vi.spyOn(Date, "now").mockReturnValue(authority.decision.expiresAt);
    return read(hash);
  });
  try {
    const result = await app.inject({ url: `/v1/files/${path}`, headers });
    expect(result.statusCode).toBe(401);
    expect(result.json()).toEqual({ error: "PLUTO_TOKEN_EXPIRED" });
  } finally {
    vi.restoreAllMocks();
  }
});

it("does not change drafts, stage objects or mint shares after storage outlives the decision", async () => {
  const store = new FileStore({ root });
  const path = "acme/app/dev/notes.txt";
  const bytes = Buffer.from("non-sensitive fixture");
  const hash = store.writeBlob(bytes);
  upsertFileRecord(db, path, bytes, email);
  grantOrgAdmin(db, email, "acme");
  const headers = await signIn();
  await app.close();
  app = await buildServer({ db, store });
  for (const method of ["draft", "stage", "share"]) {
    const expire = () => vi.spyOn(Date, "now").mockReturnValue(authority.decision.expiresAt);
    const write = store.writeBlob.bind(store),
      read = store.readBlob.bind(store);
    vi.spyOn(store, "writeBlob").mockImplementationOnce((body) => {
      expire();
      return write(body);
    });
    vi.spyOn(store, "readBlob").mockImplementationOnce((id) => {
      expire();
      return read(id);
    });
    try {
      const result =
        method === "share"
          ? await app.inject({
              method: "POST",
              url: "/v1/public-files",
              headers,
              payload: { path },
            })
          : await app.inject({
              method: "PUT",
              url:
                method === "draft"
                  ? `/v1/files/${path}`
                  : `/v1/runtimes/acme/app/dev/objects/${hash}`,
              headers: { ...headers, "content-type": "application/octet-stream" },
              payload: method === "draft" ? Buffer.from("another") : bytes,
            });
      expect(result.statusCode, method).toBe(401);
    } finally {
      vi.restoreAllMocks();
    }
  }
  expect(db.prepare("SELECT sha256 FROM file_records WHERE path=?").get(path)).toEqual({
    sha256: hash,
  });
  for (const table of ["runtime_uploads", "public_files"])
    expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
});

it("binds a protected publication to the verified subject, never the caller's claimed actor", async () => {
  const scope = { org: "acme", repo: "app", runtime: "dev" };
  const body = Buffer.from("notes");
  const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const files = [{ path: "notes", size: body.length, sha256: digest(body) }];
  const publication = { source: "draft", expectedParentHash: null, files };
  grantOrgAdmin(db, email, scope.org);
  const headers = await signIn();
  const configure = async (id: string) => {
    await app.close();
    const approvals = [
      {
        publisher: { kind: "subject", id },
        source: "draft",
        expectedParentHash: null,
        treeHash: digest(treePreimage(files)),
        expiresAt: Date.now() + 60_000,
      },
    ];
    vi.stubEnv("DOTLOCKER_RELEASE_POLICY", JSON.stringify([{ ...scope, approvals }]));
    app = await buildServer({ db, store: new FileStore({ root }) });
  };
  await configure("usr_another");
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/v1/files/acme/app/dev/notes",
        headers: { ...headers, "content-type": "application/octet-stream" },
        payload: body,
      })
    ).statusCode,
  ).toBe(204);
  const publish = () =>
    app.inject({
      method: "POST",
      url: head.replace("/head", "/versions"),
      headers: { ...headers, "x-actor-id": "usr_another" },
      payload: publication,
    });
  expect((await publish()).statusCode).toBe(403);
  await configure(subject);
  expect((await publish()).statusCode).toBe(201);
});

it("explains read-only access and logs a time-limited review request without changing the grant", async () => {
  const headers = await signIn();
  const prefix = "acme/app/dev";
  upsertFileRecord(db, prefix + "/notes", Buffer.from("private fixture"), email);
  const url = `/v1/runtimes/${prefix}/access`;
  const get = () => app.inject({ url, headers });
  const send = (payload: object) =>
    app.inject({ url: url + "-requests", method: "POST", headers, payload });
  const report = await get();
  expect(report.statusCode).toBe(200);
  expect(report.json()).toMatchObject({ read: "allowed", write: "missing_resource_grant" });
  for (const payload of [
    {},
    { hours: 0 },
    { hours: 25 },
    { hours: "1" },
    { hours: 1, org: "beta" },
    { hours: 1, email },
    { hours: 1, access: "admin" },
  ])
    expect((await send(payload)).statusCode).toBe(400);
  const before = Date.now();
  const response = await send({ hours: 1 });
  expect(response.statusCode).toBe(202);
  expect(response.json()).toMatchObject({ status: "requested", access: "write", granted: false });
  const until = response.json().until;
  expect(until).toBeGreaterThanOrEqual(before + 3600000);
  expect(until).toBeLessThanOrEqual(Date.now() + 3600000);
  const entries = recentAudit(db, "acme").filter((x) => x.action === "access_request");
  expect(entries).toMatchObject([
    { path: prefix, status: 202, warning: expect.stringContaining(new Date(until).toISOString()) },
  ]);
  expect(
    (await app.inject({ url: head.replace("head", "write-policy"), headers })).statusCode,
  ).toBe(403);
  for (const sensitive of [proof, application, email, subject, "private fixture"]) {
    expect(JSON.stringify(entries) + response.body + report.body).not.toContain(sensitive);
  }
  grantOrgAdmin(db, email, "acme");
  expect((await get()).json().write).toBe("allowed");
  expect((await send({ hours: 4 })).statusCode).toBe(409);
});

it("rechecks the authority and namespace before recording an access request", async () => {
  const headers = await signIn();
  const base = "/v1/runtimes/acme/app/dev/access";
  const send = (url: string) =>
    app.inject({ url: url + "-requests", method: "POST", headers, payload: { hours: 1 } });
  expect((await send(base)).statusCode).toBe(404);
  upsertFileRecord(db, "acme/app/dev/notes", Buffer.from("fixture"), email);
  for (const url of [
    base.replace("acme", "beta"),
    base.replace("app", "other"),
    base.replace("dev", "prod"),
  ])
    expect((await send(url)).statusCode).toBe(403);
  const upstream = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url, init) => {
    if (
      url.endsWith("/authorize") &&
      JSON.parse(String(init.body)).permission === "dotlocker:write"
    )
      return Response.json({ allowed: false });
    return upstream(url, init);
  });
  expect((await app.inject({ url: base, headers })).json().write).toBe("outside_authority");
  expect((await send(base)).statusCode).toBe(403);
  authority.offline = true;
  expect((await send(base)).statusCode).toBe(503);
  expect(recentAudit(db, "acme").some((entry) => entry.action === "access_request")).toBe(false);
});

it("does not treat authority for a literal file as authority over a manifest", async () => {
  const headers = await signIn();
  const upstream = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url, init) => {
    if (
      url === origin + "/v2/authorize" &&
      JSON.parse(String(init.body)).resource.path !== "acme/app/dev/_"
    )
      return Response.json({ allowed: false });
    return upstream(url, init);
  });
  expect((await app.inject({ url: head, headers })).statusCode).toBe(403);
  expect((await app.inject({ url: head.replace("/head", "/versions"), headers })).statusCode).toBe(
    403,
  );
});

it("requires current proof on each request, rejects substitution and allows local sign-out during outages", async () => {
  const headers = await signIn();
  const get = () => app.inject({ url: head, headers });
  expect((await app.inject({ url: head, headers: { cookie: headers.cookie } })).statusCode).toBe(
    401,
  );
  expect((await app.inject({ url: head, headers: humanHeaders })).statusCode).toBe(401);
  for (const invalid of [
    { subject: "usr_other" },
    { revokedAt: 1 },
    { expiresAt: 1 },
    { expiresAt: "not a timestamp" },
    { principalType: "machine" },
    { subject: email },
  ]) {
    const before = authority.token;
    authority.token = Object.assign({}, before, invalid);
    expect((await get()).statusCode).toBe(401);
    authority.token = before;
  }
  authority.offline = true;
  expect((await get()).statusCode).toBe(503);
  const logout = await app.inject({
    url: "/v1/auth/logout",
    method: "POST",
    headers: { cookie: headers.cookie },
  });
  expect(logout.statusCode).toBe(204);
  authority.offline = false;
  expect((await get()).statusCode).toBe(401);
});

it("rechecks local verification on every scoped request and rejects ambiguous session cookies", async () => {
  const headers = await signIn();
  const send = (cookie: string) => app.inject({ url: head, headers: { ...headers, cookie } });
  expect((await send(`${headers.cookie}; ignored=%`)).statusCode).toBe(200);
  for (const malformed of [
    "auth_token=%",
    `auth_token=; ${headers.cookie}`,
    `${headers.cookie}; ${headers.cookie}`,
  ])
    expect((await send(malformed)).statusCode).toBe(401);
  db.prepare("UPDATE users SET verified_at=NULL WHERE email=?").run(email);
  expect((await send(headers.cookie)).statusCode).toBe(401);
});

it("denies cross-app, inactive and unbound organizations without creating sessions or relinking users", async () => {
  for (const patch of [
    { application: "herald" },
    { scope: "global" },
    { organizations: [] },
    { organizations: [{ id: "org-one", role: "admin", status: "suspended" }] },
    { organizations: [...authority.organizations, ...authority.organizations] },
  ]) {
    const before = { ...authority };
    Object.assign(authority, patch);
    expect((await login()).statusCode).toBe(403);
    Object.assign(authority, before);
  }
  db.prepare("UPDATE users SET keyname_subject = NULL").run();
  vi.stubEnv("DOTLOCKER_KEYNAME_CLAIM_SINGLE_LEGACY_USER", "true");
  expect((await login()).statusCode).toBe(403);
  expect(db.prepare("SELECT keyname_subject FROM users").get()).toEqual({ keyname_subject: null });
  expect(db.prepare("SELECT count(*) AS n FROM tokens").get()).toEqual({ n: 0 });
});

it("never uses a local admin or an organization membership as a project fallback", async () => {
  grantOrgAdmin(db, email, "acme");
  const headers = await signIn();
  const get = (url: string) => app.inject({ url, headers });
  expect((await get("/v1/webhooks")).statusCode).toBe(200);
  for (const patch of [{ id: "other" }, { status: "suspended" }, { organizationId: "org-two" }]) {
    const before = authority.projects;
    authority.projects = [{ ...before[0], ...patch }];
    expect((await get(head)).statusCode).toBe(403);
    authority.projects = before;
  }
  expect((await get("/v1/runtimes/acme/unknown/dev/head")).statusCode).toBe(403);
  authority.organizations[0].role = "viewer";
  for (const path of [
    "/v1/webhooks",
    "/v1/grants/acme",
    "/v1/audit/acme",
    "/v1/operations/storage",
  ])
    expect((await get(path)).statusCode).toBe(403);
  for (const path of ["/v1/orgs", "/v1/users", "/v1/grants/org-admin", "/v1/tokens"])
    expect(
      (
        await app.inject({
          method: "POST",
          url: path,
          headers,
          payload: { name: "new-org", email },
        })
      ).statusCode,
    ).toBe(403);
  authority.organizations = [];
  for (const path of [
    head,
    "/v1/me",
    "/v1/tokens",
    "/v1/files-meta/acme",
    "/v1/resolve/acme/app",
  ]) {
    const response = await get(path);
    expect(response.statusCode).toBe(403);
    for (const sensitive of [proof, application, subject, email])
      expect(response.body).not.toContain(sensitive);
  }
});

it("rejects scoped mode bypass via legacy passwords, local sessions and standalone product keys", async () => {
  vi.stubEnv("DOTLOCKER_ENABLE_LEGACY_AUTH", "true");
  const password = await app.inject({
    method: "POST",
    url: "/v1/auth/login",
    payload: { org: "acme", email, password: "synthetic-only-credential" },
  });
  expect(password.statusCode).toBe(410);
  for (const userEmail of [null, email]) {
    const key = mintToken(db, {
      org: "acme",
      userEmail,
      scopes: [{ path: userEmail ? "acme/_session" : "acme/**", access: "read" }],
    });
    expect(
      (await app.inject({ url: head, headers: { authorization: `Bearer ${key.plaintext}` } }))
        .statusCode,
    ).toBe(401);
  }
});
