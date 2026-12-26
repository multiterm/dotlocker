import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildServer, createOrg, openDb, FileStore } from "../src/index.js";
import { sqliteAuthStore } from "../src/auth-store.js";
import { verifyMachine, machineOperations } from "../src/machine.js";
const token = "tnk_" + "a".repeat(43);
const key = () => ({
  id: "key-one",
  service: "dotlocker",
  owner: { type: "project", organizationId: "org-one", projectId: "project-one" },
  grants: [...new Set(Object.values(machineOperations))],
  expiresAt: Date.now() + 60000,
  revokedAt: null,
});
const policy = {
  keyId: "key-one",
  organizationId: "org-one",
  projectId: "project-one",
  org: "acme",
  repo: "repo",
  scopes: [
    { path: "acme/repo/dev/**", access: "read" },
    { path: "acme/repo/dev/**", access: "write" },
  ],
};
const env = {
  TENANCY_DOTLOCKER_SERVICE_TOKEN: "fixture-" + "x".repeat(32),
  DOTLOCKER_TENANCY_ORGANIZATIONS: JSON.stringify({ acme: "org-one" }),
  DOTLOCKER_TENANCY_PROJECTS: JSON.stringify({ "acme/repo": "project-one" }),
  DOTLOCKER_TENANCY_KEY_POLICIES: JSON.stringify([policy]),
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
it.each(["off", "shadow", "enforce"])(
  "machine access always requires online verification and explicit local policy in %s mode",
  async (mode) => {
    const fetcher = vi.fn(async () => Response.json({ key: key() }));
    const identity = await verifyMachine(token, {
      env: { ...env, DOTLOCKER_TENANCY_MODE: mode },
      fetcher,
    });
    expect(identity.record.userEmail).toBeNull();
    expect(identity.record.id).toBe("tenancy:key-one");
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(
      verifyMachine(token, {
        env: { ...env, DOTLOCKER_TENANCY_MODE: mode, DOTLOCKER_TENANCY_KEY_POLICIES: "[]" },
        fetcher,
      }),
    ).rejects.toMatchObject({ status: 403 });
  },
);
it.each([
  { revokedAt: 1 },
  { expiresAt: 1 },
  { service: "herald" },
  { owner: { type: "self", subject: "user" } },
])("rejects invalid authority identity %j", async (patch) => {
  await expect(
    verifyMachine(token, {
      env,
      fetcher: async () => Response.json({ key: { ...key(), ...patch } }),
    }),
  ).rejects.toMatchObject({ status: 401 });
});
it("never sends machine credentials to an alternate authority or reuses the app credential", async () => {
  const fetcher = vi.fn(async () => Response.json({ key: key() }));
  for (const patch of [
    { TENANCY_API_URL: "https://candidate.invalid" },
    { TENANCY_API_URL: "https://tenancy.keyname.dev@other.invalid" },
    { TENANCY_APPLICATION_TOKEN: env.TENANCY_DOTLOCKER_SERVICE_TOKEN },
    {
      TENANCY_DOTLOCKER_SERVICE_TOKEN: undefined,
      TENANCY_SERVICE_TOKEN: env.TENANCY_DOTLOCKER_SERVICE_TOKEN,
    },
  ]) {
    await expect(
      verifyMachine(token, { env: { ...env, ...patch }, fetcher }),
    ).rejects.toMatchObject({ status: 503 });
  }
  expect(fetcher).not.toHaveBeenCalled();
});
it("rejects conflicting application claims on machine responses", async () => {
  for (const result of [
    { application: "herald", key: key() },
    { key: { ...key(), application: "herald" } },
  ])
    await expect(
      verifyMachine(token, { env, fetcher: async () => Response.json(result) }),
    ).rejects.toMatchObject({ status: 401 });
});
it("rejects cross-project, ambiguous, and overbroad local mappings", async () => {
  const fetcher = async () => Response.json({ key: key() });
  for (const policies of [
    [{ ...policy, projectId: "other" }],
    [policy, policy],
    [{ ...policy, scopes: [{ path: "acme/**", access: "read" }] }],
  ]) {
    await expect(
      verifyMachine(token, {
        env: { ...env, DOTLOCKER_TENANCY_KEY_POLICIES: JSON.stringify(policies) },
        fetcher,
      }),
    ).rejects.toMatchObject({ status: 403 });
  }
});
it("enforces resource paths, explicit secret grants, confirmation and revocation through the actual HTTP handlers", async () => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.stubEnv("DOTLOCKER_TENANCY_MODE", "off");
  let identity = key();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ key: identity })),
  );
  const root = mkdtempSync(join(tmpdir(), "dotlocker-machine-")),
    db = openDb(":memory:");
  createOrg(db, "acme");
  const store = new FileStore({ root });
  const app = await buildServer({ db, store, authStore: sqliteAuthStore(db) });
  const headers = { authorization: `Bearer ${token}` };
  try {
    expect((await app.inject({ url: "/v1/control/access", headers })).json().principal.kind).toBe(
      "key",
    );
    for (const url of ["/v1/me", "/v1/tokens", "/v1/grants/acme"])
      expect((await app.inject({ url, headers })).statusCode).toBe(403);
    const put = (path: string, confirm = true) =>
      app.inject({
        method: "PUT",
        url: "/v1/files/" + path,
        headers: {
          ...headers,
          "content-type": "application/octet-stream",
          ...(confirm ? { "x-dotlocker-confirm": "change" } : {}),
        },
        payload: Buffer.from("PRIVATE_CONTENT"),
      });
    expect((await put("acme/repo/dev/config", false)).statusCode).toBe(400);
    expect((await put("acme/other/dev/config")).statusCode).toBe(403);
    expect((await put("acme/repo/dev/config")).statusCode).toBe(204);
    identity.grants = [machineOperations.metadata];
    expect((await app.inject({ url: "/v1/files/acme/repo/dev/config", headers })).statusCode).toBe(
      403,
    );
    const metadata = await app.inject({ url: "/v1/files-meta/acme/repo/dev", headers });
    expect(metadata.statusCode).toBe(200);
    expect(metadata.body).not.toContain("PRIVATE_CONTENT");
    for (const url of [
      "/v1/resolve/acme/repo/dev",
      "/v1/runtimes/acme/repo/dev/head",
      "/v1/runtimes/acme/repo/dev/versions",
    ])
      expect((await app.inject({ url, headers })).statusCode).toBe(200);
    expect((await app.inject({ url: "/v1/resolve/acme/other/dev", headers })).statusCode).toBe(403);
    vi.stubEnv(
      "DOTLOCKER_TENANCY_KEY_POLICIES",
      JSON.stringify([{ ...policy, scopes: [{ path: "acme/repo/dev/_", access: "read" }] }]),
    );
    expect((await app.inject({ url: "/v1/runtimes/acme/repo/dev/head", headers })).statusCode).toBe(
      403,
    );
    const access = (await app.inject({ url: "/v1/control/access", headers })).json();
    for (const operation of ["head", "versions"])
      expect(access.operations).toContainEqual(
        expect.objectContaining({ operation, status: "missing_resource_permission" }),
      );
    vi.stubEnv("DOTLOCKER_TENANCY_KEY_POLICIES", env.DOTLOCKER_TENANCY_KEY_POLICIES);
    identity.grants = [machineOperations.get];
    expect((await app.inject({ url: "/v1/files/acme/repo/dev/config", headers })).body).toBe(
      "PRIVATE_CONTENT",
    );
    identity.revokedAt = Date.now() as any;
    expect((await app.inject({ url: "/v1/files/acme/repo/dev/config", headers })).statusCode).toBe(
      401,
    );
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
