import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  buildServer,
  createOrg,
  mintToken,
  openDb,
  FileStore,
  createUser,
  grantOrgAdmin,
  grantRuntime,
  webhookBatch,
  type DB,
} from "../src/index.js";
import type { FastifyInstance } from "fastify";
import { humanHeaders, mockAuthority } from "./authority-fixture.js";
import { sqliteAuthStore } from "../src/auth-store.js";

describe("HTTP layer", () => {
  let db: DB;
  let store: FileStore;
  let app: FastifyInstance;
  let root: string;
  let acmeReadToken: string;
  let acmeWriteToken: string;

  beforeEach(async () => {
    process.env.PLUTO_ENABLE_LEGACY_AUTH = "true";
    root = mkdtempSync(join(tmpdir(), "pluto-http-"));
    db = openDb(":memory:");
    store = new FileStore({ root });
    createOrg(db, "acme");
    createOrg(db, "beta");

    acmeReadToken = mintToken(db, {
      org: "acme",
      scopes: [{ path: "acme/**", access: "read" }],
      label: "read",
    }).plaintext;

    acmeWriteToken = mintToken(db, {
      org: "acme",
      scopes: [
        { path: "acme/payments/**", access: "read" },
        { path: "acme/payments/api/.env.staging", access: "write" },
        { path: "acme/payments/api/banner.txt", access: "write" },
      ],
      label: "publisher",
    }).plaintext;

    app = await buildServer({
      db,
      store,
      rateLimit: { defaultsPerMinute: 10000 },
    });
  });

  afterEach(async () => {
    delete process.env.PLUTO_ENABLE_LEGACY_AUTH;
    delete process.env.PLUTO_KEYNAME_CLAIM_SINGLE_LEGACY_USER;
    delete process.env.PLUTO_BOOTSTRAP_FIRST_KEYNAME_USER;
    delete process.env.PLUTO_BOOTSTRAP_KEYNAME_DOMAINS;
    delete process.env.PLUTO_BOOTSTRAP_ORG;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  describe("/v1/health", () => {
    it("returns 200 without auth", async () => {
      const r = await app.inject({ method: "GET", url: "/v1/health" });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ ok: true });
    });

    it("returns 200 and {ok,version} with no Authorization header (Fastify 5 regression)", async () => {
      const r = await app.inject({ method: "GET", url: "/v1/health" });
      expect(r.statusCode).toBe(200);
      const body = r.json() as { ok: unknown; version: unknown };
      expect(body.ok).toBe(true);
      expect(typeof body.version).toBe("string");
    });
  });

  describe("auth", () => {
    async function scopedLogin(userEmail: string, subject: string) {
      const { authority } = mockAuthority();
      Object.assign(authority.token, { userEmail, subject });
      await app.close();
      app = await buildServer({ db, store });
      return () =>
        app.inject({ method: "POST", url: "/v1/auth/keyname/session", headers: humanHeaders });
    }

    it("establishes a Pluto session from an auth.js access token without replacing the user", async () => {
      createUser(db, {
        email: "keyname@example.com",
        password: "existing-password-is-retained",
        verified: true,
      });
      grantOrgAdmin(db, "keyname@example.com", "acme");
      const login = await scopedLogin("keyname@example.com", "kn_subject_123");
      expect((await login()).statusCode).toBe(403);
      db.prepare("UPDATE users SET keyname_subject = ? WHERE email = ?").run(
        "kn_subject_123",
        "keyname@example.com",
      );
      const response = await login();

      expect(response.statusCode).toBe(200);
      expect(JSON.stringify(response.headers["set-cookie"])).toContain("auth_token=");
      expect(
        db.prepare("SELECT keyname_subject FROM users WHERE email = ?").get("keyname@example.com"),
      ).toMatchObject({ keyname_subject: "kn_subject_123" });
    });

    it("requires explicit provisioning of the first allowed Keyname user even on an empty deployment", async () => {
      db.exec("DELETE FROM tokens; DELETE FROM orgs;");
      process.env.PLUTO_BOOTSTRAP_FIRST_KEYNAME_USER = "true";
      process.env.PLUTO_BOOTSTRAP_KEYNAME_DOMAINS = "honeycluster.io";
      process.env.PLUTO_BOOTSTRAP_ORG = "honeycluster";
      const login = await scopedLogin("owner@honeycluster.io", "kn_bootstrap_subject");
      vi.stubEnv("DOTLOCKER_TENANCY_ORGANIZATIONS", '{"honeycluster":"org-one"}');
      vi.stubEnv("DOTLOCKER_TENANCY_PROJECTS", "{}");
      expect((await login()).statusCode).toBe(403);
      expect(await sqliteAuthStore(db).isEmpty()).toBe(true);
      // Synthetic operator setup is separate from HTTP authentication.
      createUser(db, {
        email: "owner@honeycluster.io",
        password: "synthetic-password-only",
        verified: true,
      });
      db.prepare("UPDATE users SET keyname_subject = ? WHERE email = ?").run(
        "kn_bootstrap_subject",
        "owner@honeycluster.io",
      );
      await sqliteAuthStore(db).createOrganization("honeycluster", "owner@honeycluster.io");
      const response = await login();

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        org: "honeycluster",
        userEmail: "owner@honeycluster.io",
      });
      expect(
        db
          .prepare("SELECT role FROM org_memberships WHERE email = ? AND org = ?")
          .get("owner@honeycluster.io", "honeycluster"),
      ).toMatchObject({ role: "org_admin" });
    });

    it("requires a separate legacy Keyname email link upgrade to the immutable subject", async () => {
      createUser(db, {
        email: "admin@legacy.invalid",
        password: "existing-password-is-retained",
        verified: true,
      });
      grantOrgAdmin(db, "admin@legacy.invalid", "acme");
      db.prepare("UPDATE users SET keyname_subject = ? WHERE email = ?").run(
        "owner@honeycluster.io",
        "admin@legacy.invalid",
      );
      const login = await scopedLogin("owner@honeycluster.io", "kn_immutable_subject");
      expect((await login()).statusCode).toBe(403);
      const offline = sqliteAuthStore(db);
      expect(await offline.keynameIdentity("admin@legacy.invalid")).toBe("owner@honeycluster.io");
      const identity = {
        email: "owner@honeycluster.io",
        subject: "kn_immutable_subject",
        emailVerified: true,
      };
      await expect(offline.resolveKeynameIdentity(identity)).rejects.toMatchObject({ status: 403 });
      expect(await offline.keynameIdentity("admin@legacy.invalid")).toBe(identity.email);
      // Simulate separately reviewed binding by exact local account and prior value.
      expect(
        db
          .prepare("UPDATE users SET keyname_subject=? WHERE email=? AND keyname_subject=?")
          .run(identity.subject, "admin@legacy.invalid", identity.email).changes,
      ).toBe(1);
      await expect(offline.resolveKeynameIdentity(identity)).resolves.toMatchObject({
        email: "admin@legacy.invalid",
      });
      const response = await login();

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ userEmail: "admin@legacy.invalid" });
      expect(
        db.prepare("SELECT keyname_subject FROM users WHERE email = ?").get("admin@legacy.invalid"),
      ).toMatchObject({ keyname_subject: "kn_immutable_subject" });
    });

    it("keeps sole legacy account migration out of the HTTP sign-in path", async () => {
      process.env.PLUTO_KEYNAME_CLAIM_SINGLE_LEGACY_USER = "true";
      createUser(db, {
        email: "admin@legacy.invalid",
        password: "existing-password-is-retained",
        verified: true,
      });
      grantOrgAdmin(db, "admin@legacy.invalid", "acme");
      const login = await scopedLogin("operator@example.com", "kn_migrated_subject");
      expect((await login()).statusCode).toBe(403);
      const offline = sqliteAuthStore(db);
      expect(await offline.keynameIdentity("admin@legacy.invalid")).toBeNull();
      for (const email of ["operator@example.com", "admin@legacy.invalid"]) {
        await expect(
          offline.resolveKeynameIdentity({
            email,
            subject: "kn_migrated_subject",
            emailVerified: true,
          }),
        ).rejects.toMatchObject({ status: 403 });
        expect(await offline.keynameIdentity("admin@legacy.invalid")).toBeNull();
      }
      expect(
        db
          .prepare("UPDATE users SET keyname_subject=? WHERE email=? AND keyname_subject IS NULL")
          .run("kn_migrated_subject", "admin@legacy.invalid").changes,
      ).toBe(1);
      const response = await login();

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ org: "acme", userEmail: "admin@legacy.invalid" });
      expect(
        db.prepare("SELECT keyname_subject FROM users WHERE email = ?").get("admin@legacy.invalid"),
      ).toMatchObject({ keyname_subject: "kn_migrated_subject" });
    });

    it("401 without bearer", async () => {
      const r = await app.inject({
        method: "GET",
        url: "/v1/files/acme/api/.env.prod",
      });
      expect(r.statusCode).toBe(401);
    });

    it("401 with garbage bearer", async () => {
      const r = await app.inject({
        method: "GET",
        url: "/v1/files/acme/api/.env.prod",
        headers: { authorization: "Bearer garbage" },
      });
      expect(r.statusCode).toBe(401);
    });
  });

  describe("tenant isolation", () => {
    it("forbids reading another org with valid token", async () => {
      const r = await app.inject({
        method: "GET",
        url: "/v1/files/beta/api/.env.prod",
        headers: { authorization: `Bearer ${acmeReadToken}` },
      });
      expect(r.statusCode).toBe(403);
    });
  });

  describe("GET /v1/files", () => {
    it("returns ciphertext when scope authorizes", async () => {
      store.write("acme/api/.env.prod", Buffer.from("CIPHER"));
      const r = await app.inject({
        method: "GET",
        url: "/v1/files/acme/api/.env.prod",
        headers: { authorization: `Bearer ${acmeReadToken}` },
      });
      expect(r.statusCode).toBe(200);
      expect(r.body).toBe("CIPHER");
    });

    it("404 when file missing", async () => {
      const r = await app.inject({
        method: "GET",
        url: "/v1/files/acme/api/.env.prod",
        headers: { authorization: `Bearer ${acmeReadToken}` },
      });
      expect(r.statusCode).toBe(404);
    });

    it("400 on traversal", async () => {
      const r = await app.inject({
        method: "GET",
        url: "/v1/files/acme/..%2Fetc/.env.prod",
        headers: { authorization: `Bearer ${acmeReadToken}` },
      });
      expect([400, 404]).toContain(r.statusCode);
    });
  });

  it("retains redacted Fastify input, payload and rate-limit status codes", async () => {
    const put = (type: string, payload: string | Buffer) =>
      app.inject({
        method: "PUT",
        url: "/v1/files/acme/payments/api/banner.txt",
        headers: { authorization: `Bearer ${acmeWriteToken}`, "content-type": type },
        payload,
      });
    const oversized = await put("application/octet-stream", Buffer.alloc(256 * 1024 + 1));
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json()).toEqual({ error: "PLUTO_PAYLOAD_TOO_LARGE" });
    const invalid = await put("application/json", '{"fixture":');
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({ error: "PLUTO_INVALID_BODY" });
    const unsupported = await put("image/jpg", "fixture");
    expect(unsupported.statusCode).toBe(415);
    expect(unsupported.json()).toEqual({ error: "PLUTO_UNSUPPORTED_MEDIA_TYPE" });
    await app.close();
    app = await buildServer({ db, store, rateLimit: { defaultsPerMinute: 1 } });
    const probe = () => app.inject({ url: "/v1/ready" });
    expect((await probe()).statusCode).toBe(200);
    const limited = await probe();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: "PLUTO_RATE_LIMITED" });
  });

  describe("PUT /v1/files", () => {
    it("writes within write scope", async () => {
      const encrypted = `EXAMPLE=encrypted:${"A".repeat(132)}`;
      const r = await app.inject({
        method: "PUT",
        url: "/v1/files/acme/payments/api/.env.staging",
        headers: {
          authorization: `Bearer ${acmeWriteToken}`,
          "content-type": "application/octet-stream",
        },
        payload: Buffer.from(encrypted),
      });
      expect(r.statusCode).toBe(204);
      expect(store.read("acme/payments/api/.env.staging").toString()).toBe(encrypted);
      const shared = await app.inject({
        method: "POST",
        url: "/v1/public-files",
        headers: { authorization: `Bearer ${acmeWriteToken}` },
        payload: { path: "acme/payments/api/.env.staging" },
      });
      expect(shared.statusCode).toBe(403);
    });

    it("publishes and revokes an opt-in public asset", async () => {
      const path = "acme/payments/api/banner.txt";
      const uploaded = await app.inject({
        method: "PUT",
        url: `/v1/files/${path}`,
        headers: {
          authorization: `Bearer ${acmeWriteToken}`,
          "content-type": "application/octet-stream",
        },
        payload: Buffer.from("public-body"),
      });
      expect(uploaded.statusCode).toBe(204);
      const published = await app.inject({
        method: "POST",
        url: "/v1/public-files",
        headers: { authorization: `Bearer ${acmeWriteToken}` },
        payload: { path },
      });
      expect(published.statusCode).toBe(201);
      const url = (published.json() as { url: string }).url;
      const publicRead = await app.inject({ method: "GET", url });
      expect(publicRead.statusCode).toBe(200);
      expect(publicRead.body).toBe("public-body");
      expect(publicRead.headers["cache-control"]).toContain("public");
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: "/v1/public-files",
            headers: { authorization: `Bearer ${acmeWriteToken}` },
            payload: { path },
          })
        ).statusCode,
      ).toBe(204);
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(404);
    });

    it("403 outside narrow write scope", async () => {
      const r = await app.inject({
        method: "PUT",
        url: "/v1/files/acme/payments/api/.env.prod",
        headers: {
          authorization: `Bearer ${acmeWriteToken}`,
          "content-type": "application/octet-stream",
        },
        payload: Buffer.from("encrypted"),
      });
      expect(r.statusCode).toBe(403);
    });

    it("403 when read-only token tries to write", async () => {
      const r = await app.inject({
        method: "PUT",
        url: "/v1/files/acme/api/.env.prod",
        headers: {
          authorization: `Bearer ${acmeReadToken}`,
          "content-type": "application/octet-stream",
        },
        payload: Buffer.from("x"),
      });
      expect(r.statusCode).toBe(403);
    });
  });

  describe("auth API + grants", () => {
    it("does not issue standalone sessions for bound subjects or malformed selectors and deadlines", async () => {
      const email = "standalone@example.test";
      const password = "fixture-password-only";
      createUser(db, { email, password, verified: true });
      grantOrgAdmin(db, email, "acme");
      vi.stubEnv("PLUTO_TRUST_TAILSCALE_HEADERS", "true");
      const login = (payload: object) =>
        app.inject({
          method: "POST",
          url: "/v1/auth/login",
          payload: { email, password, ...payload },
        });
      const proxy = (payload: object) =>
        app.inject({
          method: "POST",
          url: "/v1/auth/tailscale",
          headers: { "tailscale-user-login": email },
          payload: { org: "acme", ...payload },
        });
      for (const invalid of [
        { org: "/bad" },
        { label: "keyname:other" },
        { expiresSeconds: 1.25 },
        { expiresSeconds: -2 },
        { expiresSeconds: "never" },
        { expiresSeconds: 43_201 },
      ]) {
        expect((await login(invalid)).statusCode).toBe(400);
        expect((await proxy(invalid)).statusCode).toBe(400);
      }
      db.prepare("UPDATE users SET keyname_subject=? WHERE email=?").run("usr_bound", email);
      for (const send of [login, proxy]) expect((await send({})).statusCode).toBe(403);
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM tokens WHERE user_email=?").get(email),
      ).toEqual({ count: 0 });
    });

    it("does not disclose other organizations or broader owner grants to a narrow product key", async () => {
      const email = "limited@example.test";
      createUser(db, { email, password: "synthetic-login-only", verified: true });
      for (const org of ["acme", "beta"]) grantOrgAdmin(db, email, org);
      const scopes = [{ path: "acme/app/dev/notes", access: "read" as const }];
      const key = mintToken(db, { org: "acme", userEmail: email, scopes });
      const result = await app.inject({
        url: "/v1/me",
        headers: { authorization: `Bearer ${key.plaintext}` },
      });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({
        token: { org: "acme", scopes },
        orgs: ["acme"],
        grants: [],
      });
      expect(result.body).not.toContain("beta");
    });

    it("rejects reserved and non-displayable labels and contradictory proxy identities before issuance", async () => {
      const email = "labels@example.test",
        password = "synthetic-login-only";
      createUser(db, { email, password, verified: true });
      grantOrgAdmin(db, email, "acme");
      vi.stubEnv("PLUTO_TRUST_TAILSCALE_HEADERS", "true");
      const proxy = await app.inject({
        method: "POST",
        url: "/v1/auth/tailscale",
        headers: { "tailscale-user-login": email, "x-webauth-user": "other@example.test" },
        payload: { org: "acme" },
      });
      expect(proxy.statusCode).toBe(400);
      const login = (fields: object) =>
        app.inject({
          method: "POST",
          url: "/v1/auth/login",
          payload: { email, password, ...fields },
        });
      const session = await login({});
      expect(session.statusCode).toBe(200);
      for (const label of [
        "keyname:other",
        " KEYNAME:other",
        "line\nbreak",
        "bidi\u202e",
        "z".repeat(257),
      ]) {
        expect((await login({ label })).statusCode).toBe(400);
        const response = await app.inject({
          method: "POST",
          url: "/v1/tokens",
          headers: { authorization: `Bearer ${session.json().token}` },
          payload: { label, scopes: [{ path: "acme/**", access: "read" }] },
        });
        expect(response.statusCode).toBe(400);
      }
      expect(db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE user_email=?").get(email)).toEqual({
        n: 1,
      });
    });

    it("logs in a user and gates sync to runtime grants", async () => {
      createUser(db, {
        email: "agent@example.com",
        password: "correct-horse-battery-staple",
        verified: true,
      });
      grantRuntime(db, {
        email: "agent@example.com",
        org: "acme",
        repo: "portal",
        runtime: "preview",
        access: "read",
      });
      store.write("acme/portal/dev/.env", Buffer.from("dev"));
      store.write("acme/portal/preview/.env", Buffer.from("preview"));

      const login = await app.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: {
          email: "agent@example.com",
          password: "correct-horse-battery-staple",
          org: "acme",
        },
      });
      expect(login.statusCode).toBe(200);
      const token = (login.json() as { token: string }).token;

      const manifest = await app.inject({
        method: "GET",
        url: "/v1/resolve/acme/portal",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(manifest.json()).toEqual({ files: ["acme/portal/preview/.env"] });
    });

    it("lets a granted user mint and revoke a scoped token via API", async () => {
      createUser(db, {
        email: "token-user@example.com",
        password: "correct-horse-battery-staple",
        verified: true,
      });
      grantRuntime(db, {
        email: "token-user@example.com",
        org: "acme",
        repo: "portal",
        runtime: "preview",
        access: "read",
      });
      const login = await app.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: {
          email: "token-user@example.com",
          password: "correct-horse-battery-staple",
          org: "acme",
        },
      });
      const session = (login.json() as { token: string }).token;
      const minted = await app.inject({
        method: "POST",
        url: "/v1/tokens",
        headers: { authorization: `Bearer ${session}` },
        payload: { scopes: [{ path: "acme/portal/preview/**", access: "read" }], label: "agent" },
      });
      expect(minted.statusCode).toBe(200);
      const mintedBody = minted.json() as { token: string; record: { id: string } };
      const id = mintedBody.record.id;
      const updated = await app.inject({
        method: "PATCH",
        url: `/v1/tokens/${id}`,
        headers: { authorization: `Bearer ${session}` },
        payload: { scopes: [{ path: "acme/portal/preview/config/**", access: "read" }] },
      });
      expect(updated.statusCode).toBe(200);
      expect((updated.json() as { record: { scopes: unknown[] } }).record.scopes).toEqual([
        { path: "acme/portal/preview/config/**", access: "read" },
      ]);
      const listed = await app.inject({
        method: "GET",
        url: "/v1/tokens",
        headers: { authorization: `Bearer ${session}` },
      });
      expect(
        (listed.json() as { tokens: Array<{ id: string; label: string; scopes: unknown[] }> })
          .tokens,
      ).toEqual([
        expect.objectContaining({
          id,
          label: "agent",
          scopes: [{ path: "acme/portal/preview/config/**", access: "read" }],
        }),
      ]);
      const outsideEditedScope = await app.inject({
        method: "GET",
        url: "/v1/files/acme/portal/preview/.env",
        headers: { authorization: `Bearer ${mintedBody.token}` },
      });
      expect(outsideEditedScope.statusCode).toBe(403);
      const revoked = await app.inject({
        method: "DELETE",
        url: `/v1/tokens/${id}`,
        headers: { authorization: `Bearer ${session}` },
      });
      expect(revoked.statusCode).toBe(204);
    });

    it("lets an authenticated user create and switch to an organization", async () => {
      createUser(db, {
        email: "org-owner@example.com",
        password: "correct-horse-battery-staple",
        verified: true,
      });
      grantRuntime(db, {
        email: "org-owner@example.com",
        org: "acme",
        repo: "portal",
        runtime: "preview",
        access: "read",
      });
      const login = await app.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: {
          email: "org-owner@example.com",
          password: "correct-horse-battery-staple",
          org: "acme",
        },
      });
      const session = (login.json() as { token: string }).token;
      const created = await app.inject({
        method: "POST",
        url: "/v1/orgs",
        headers: { authorization: `Bearer ${session}` },
        payload: { name: "new-team" },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json()).toEqual({ org: "new-team" });
      const switched = await app.inject({
        method: "POST",
        url: "/v1/auth/switch-org",
        headers: { authorization: `Bearer ${session}` },
        payload: { org: "new-team" },
      });
      expect(switched.statusCode).toBe(200);
      expect(switched.json()).toMatchObject({
        token: { id: (login.json() as { tokenId: string }).tokenId, org: "new-team" },
        orgs: ["acme", "new-team"],
      });
      const me = await app.inject({
        method: "GET",
        url: "/v1/me",
        headers: { authorization: `Bearer ${session}` },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({ token: { org: "new-team" } });
    });

    it("supports Tailscale trusted-header login when enabled", async () => {
      process.env.PLUTO_TRUST_TAILSCALE_HEADERS = "true";
      createUser(db, {
        email: "ts@example.com",
        password: "correct-horse-battery-staple",
        verified: true,
      });
      grantRuntime(db, {
        email: "ts@example.com",
        org: "acme",
        repo: "portal",
        runtime: "preview",
        access: "read",
      });
      const login = await app.inject({
        method: "POST",
        url: "/v1/auth/tailscale",
        headers: { "tailscale-user-login": "ts@example.com" },
        payload: { org: "acme" },
      });
      delete process.env.PLUTO_TRUST_TAILSCALE_HEADERS;
      expect(login.statusCode).toBe(200);
      expect(login.json()).toHaveProperty("token");
    });

    it("retires native TOTP because MFA is managed by Keyname", async () => {
      createUser(db, {
        email: "mfa@example.com",
        password: "correct-horse-battery-staple",
        verified: true,
      });
      grantOrgAdmin(db, "mfa@example.com", "acme");
      const login = await app.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: {
          email: "mfa@example.com",
          password: "correct-horse-battery-staple",
          org: "acme",
        },
      });
      const token = (login.json() as { token: string }).token;
      const setup = await app.inject({
        method: "POST",
        url: "/v1/mfa/totp/setup",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(setup.statusCode).toBe(410);
      expect(setup.json()).toMatchObject({ error: "PLUTO_KEYNAME_AUTH_REQUIRED" });
    });

    it("records file metadata and exposes audit to org admins", async () => {
      createUser(db, {
        email: "audit-admin@example.com",
        password: "correct-horse-battery-staple",
        verified: true,
      });
      grantOrgAdmin(db, "audit-admin@example.com", "acme");
      const login = await app.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: {
          email: "audit-admin@example.com",
          password: "correct-horse-battery-staple",
          org: "acme",
        },
      });
      const token = (login.json() as { token: string }).token;
      const put = await app.inject({
        method: "PUT",
        url: "/v1/files/acme/portal/preview/test.txt",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
        payload: Buffer.from("hello"),
      });
      expect(put.statusCode).toBe(204);
      const meta = await app.inject({
        method: "GET",
        url: "/v1/files-meta/acme/portal/preview",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(meta.json()).toMatchObject({
        files: [
          { path: "acme/portal/preview/test.txt", size: 5, uploadedBy: "audit-admin@example.com" },
        ],
      });
      const audit = await app.inject({
        method: "GET",
        url: "/v1/audit/acme",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(audit.statusCode).toBe(200);
      expect(
        (audit.json() as { audit: Array<{ action: string }> }).audit.some(
          (a) => a.action === "put",
        ),
      ).toBe(true);
      const del = await app.inject({
        method: "DELETE",
        url: "/v1/files/acme/portal/preview/test.txt",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(del.statusCode).toBe(204);
      expect(() => store.read("acme/portal/preview/test.txt")).toThrow();
    });

    it("lets org admins configure signed webhooks and records deliveries", async () => {
      createUser(db, {
        email: "hooks-admin@example.com",
        password: "correct-horse-battery-staple",
        verified: true,
      });
      grantOrgAdmin(db, "hooks-admin@example.com", "acme");
      const login = await app.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: {
          email: "hooks-admin@example.com",
          password: "correct-horse-battery-staple",
          org: "acme",
        },
      });
      const token = (login.json() as { token: string }).token;
      const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const created = await app.inject({
        method: "POST",
        url: "/v1/webhooks",
        headers: { authorization: `Bearer ${token}` },
        payload: {
          name: "runtime events",
          url: "https://hooks.example.test/pluto",
          events: ["put", "version"],
        },
      });
      expect(created.statusCode).toBe(201);
      const result = created.json() as { webhook: { id: string }; secret: string };
      expect(result.secret).toMatch(/^plwhsec_/);

      const put = await app.inject({
        method: "PUT",
        url: "/v1/files/acme/portal/preview/hook.txt",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
        payload: Buffer.from("hook"),
      });
      expect(put.statusCode).toBe(204);
      expect(fetchMock).not.toHaveBeenCalled();
      const count = await webhookBatch(
        { db },
        async (_org, url, init) => (await fetch(url, init)).status,
      );
      expect(count).toBe(1);
      expect(fetchMock).toHaveBeenCalledOnce();
      const request = fetchMock.mock.calls[0];
      expect((request?.[1] as RequestInit).headers).toMatchObject({
        "x-pluto-event": "pluto.put",
      });
      const deliveries = await app.inject({
        method: "GET",
        url: `/v1/webhooks/${result.webhook.id}/deliveries`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(deliveries.statusCode).toBe(200);
      expect(deliveries.json()).toMatchObject({
        deliveries: [{ event: "put", status: "delivered", responseStatus: 200 }],
      });
    });

    it("org admin can grant repo access via API", async () => {
      createUser(db, {
        email: "admin@example.com",
        password: "correct-horse-battery-staple",
        verified: true,
      });
      createUser(db, {
        email: "dev@example.com",
        password: "correct-horse-battery-staple",
        verified: true,
      });
      grantOrgAdmin(db, "admin@example.com", "acme");
      const login = await app.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: {
          email: "admin@example.com",
          password: "correct-horse-battery-staple",
          org: "acme",
        },
      });
      const token = (login.json() as { token: string }).token;
      const grant = await app.inject({
        method: "POST",
        url: "/v1/grants/repo",
        headers: { authorization: `Bearer ${token}` },
        payload: { email: "dev@example.com", org: "acme", repo: "portal", access: "read" },
      });
      expect(grant.statusCode).toBe(200);
      expect(grant.json()).toMatchObject({
        grant: { email: "dev@example.com", org: "acme", repo: "portal", access: "read" },
      });
      const grants = await app.inject({
        method: "GET",
        url: "/v1/grants/acme",
        headers: { authorization: `Bearer ${token}` },
      });
      expect((grants.json() as { grants: unknown[] }).grants.length).toBeGreaterThan(0);
      const revoked = await app.inject({
        method: "DELETE",
        url: "/v1/grants",
        headers: { authorization: `Bearer ${token}` },
        payload: { email: "dev@example.com", org: "acme", repo: "portal" },
      });
      expect(revoked.statusCode).toBe(204);
    });
  });

  describe("runtime versions", () => {
    it("keeps the current version for identical trees and appends changed trees", async () => {
      const token = mintToken(db, {
        org: "acme",
        scopes: [
          { path: "acme/portal/**", access: "read" },
          { path: "acme/portal/**", access: "write" },
        ],
      }).plaintext;
      const auth = { authorization: `Bearer ${token}` };
      const firstBody = Buffer.from("first");
      const firstSha = createHash("sha256").update(firstBody).digest("hex");
      const staged = await app.inject({
        method: "PUT",
        url: `/v1/runtimes/acme/portal/preview/objects/${firstSha}`,
        headers: { ...auth, "content-type": "application/octet-stream" },
        payload: firstBody,
      });
      expect(staged.statusCode).toBe(204);
      const beforeCommit = await app.inject({
        method: "GET",
        url: "/v1/files/acme/portal/preview/config.txt",
        headers: auth,
      });
      expect(beforeCommit.statusCode).toBe(404);

      const first = await app.inject({
        method: "POST",
        url: "/v1/runtimes/acme/portal/preview/versions",
        headers: auth,
        payload: {
          expectedParentHash: null,
          files: [{ path: "config.txt", sha256: firstSha, size: firstBody.length }],
        },
      });
      expect(first.statusCode).toBe(201);
      const firstVersion = (first.json() as { version: { hash: string; shortHash: string } })
        .version;
      expect(firstVersion.hash).toHaveLength(64);
      expect(firstVersion.shortHash).toBe(firstVersion.hash.slice(0, 12));

      const unchanged = await app.inject({
        method: "POST",
        url: "/v1/runtimes/acme/portal/preview/versions",
        headers: auth,
        payload: {
          expectedParentHash: firstVersion.hash,
          files: [{ path: "config.txt", sha256: firstSha, size: firstBody.length }],
        },
      });
      expect(unchanged.statusCode).toBe(200);
      expect(unchanged.json()).toMatchObject({
        created: false,
        version: { hash: firstVersion.hash },
      });

      const secondBody = Buffer.from("second");
      const secondSha = createHash("sha256").update(secondBody).digest("hex");
      await app.inject({
        method: "PUT",
        url: `/v1/runtimes/acme/portal/preview/objects/${secondSha}`,
        headers: { ...auth, "content-type": "application/octet-stream" },
        payload: secondBody,
      });
      const whileStaged = await app.inject({
        method: "GET",
        url: "/v1/files/acme/portal/preview/config.txt",
        headers: auth,
      });
      expect(whileStaged.body).toBe("first");
      const second = await app.inject({
        method: "POST",
        url: "/v1/runtimes/acme/portal/preview/versions",
        headers: auth,
        payload: {
          expectedParentHash: firstVersion.hash,
          files: [{ path: "config.txt", sha256: secondSha, size: secondBody.length }],
        },
      });
      expect(second.statusCode).toBe(201);
      expect(second.json()).toMatchObject({
        created: true,
        version: { parentHash: firstVersion.hash },
      });

      const conflict = await app.inject({
        method: "POST",
        url: "/v1/runtimes/acme/portal/preview/versions",
        headers: auth,
        payload: {
          expectedParentHash: firstVersion.hash,
          files: [{ path: "config.txt", sha256: firstSha, size: firstBody.length }],
        },
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toMatchObject({
        error: "PLUTO_CONFLICT",
        expectedParentHash: firstVersion.hash,
      });

      const history = await app.inject({
        method: "GET",
        url: "/v1/runtimes/acme/portal/preview/versions",
        headers: auth,
      });
      expect(history.statusCode).toBe(200);
      expect((history.json() as { versions: unknown[] }).versions).toHaveLength(2);
    });
  });

  describe("GET /v1/resolve", () => {
    beforeEach(() => {
      store.write("acme/.env", Buffer.from("a"));
      store.write("acme/payments/.env", Buffer.from("b"));
      store.write("acme/payments/api/.env", Buffer.from("c"));
      store.write("acme/payments/api/.env.prod", Buffer.from("d"));
    });

    it("returns files under a repo/runtime prefix", async () => {
      const r = await app.inject({
        method: "GET",
        url: "/v1/resolve/acme/payments/api",
        headers: { authorization: `Bearer ${acmeReadToken}` },
      });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({
        files: ["acme/payments/api/.env", "acme/payments/api/.env.prod"],
      });
    });

    it("filters by token's read scope", async () => {
      const narrowToken = mintToken(db, {
        org: "acme",
        scopes: [{ path: "acme/payments/api/.env.prod", access: "read" }],
      }).plaintext;
      const r = await app.inject({
        method: "GET",
        url: "/v1/resolve/acme/payments/api",
        headers: { authorization: `Bearer ${narrowToken}` },
      });
      expect(r.json()).toEqual({
        files: ["acme/payments/api/.env.prod"],
      });
    });

    it("sync manifest is scope-gated by repo/runtime", async () => {
      store.write("acme/portal/dev/.env", Buffer.from("dev"));
      store.write("acme/portal/preview/.env", Buffer.from("preview"));
      store.write("acme/portal/prod/.env", Buffer.from("prod"));
      store.write("acme/drones/prod/.env", Buffer.from("drones"));

      const previewToken = mintToken(db, {
        org: "acme",
        scopes: [{ path: "acme/portal/preview/**", access: "read" }],
      }).plaintext;
      const preview = await app.inject({
        method: "GET",
        url: "/v1/resolve/acme/portal",
        headers: { authorization: `Bearer ${previewToken}` },
      });
      expect(preview.json()).toEqual({ files: ["acme/portal/preview/.env"] });

      const admin = await app.inject({
        method: "GET",
        url: "/v1/resolve/acme/portal",
        headers: { authorization: `Bearer ${acmeReadToken}` },
      });
      expect(admin.json()).toEqual({
        files: ["acme/portal/dev/.env", "acme/portal/preview/.env", "acme/portal/prod/.env"],
      });
    });

    it("403 across orgs", async () => {
      const r = await app.inject({
        method: "GET",
        url: "/v1/resolve/beta/payments/api",
        headers: { authorization: `Bearer ${acmeReadToken}` },
      });
      expect(r.statusCode).toBe(403);
    });
  });
});
