import { expect, it, vi } from "vitest";
import { editableKey, keyPath, keyReminder } from "../src/features/access/keys";
import { PlutoApi, type ApiKeyRecord } from "../src/lib/api";

const day = 86400000;
const key: ApiKeyRecord = {
  org: "acme",
  userEmail: "owner@example.invalid",
  service: null,
  id: "fixture",
  label: "test",
  scopes: [],
  createdAt: day,
  expiresAt: 120 * day,
  revokedAt: null,
};

it("round-trips simple subtree scopes without silently broadening complex keys", () => {
  for (const path of ["acme/**", "acme/app/**", "acme/app/_/**"]) {
    const input = editableKey("acme", { ...key, scopes: [{ path, access: "write" }] });
    expect(input).toMatchObject({ write: true, read: false });
    expect(keyPath("acme", input!.allRepos, input!.repo, input!.runtime)).toBe(path);
  }
  for (const path of [
    "acme/_session",
    "beta/**",
    "acme/app/dev",
    "acme/*/dev/**",
    "acme/app/dev/notes",
    "acme/app/dev/folder/**",
  ])
    expect(editableKey("acme", { ...key, scopes: [{ path, access: "read" }] })).toBeNull();
  expect(
    editableKey("acme", {
      ...key,
      scopes: [
        { path: "acme/app/**", access: "read" },
        { path: "acme/app/dev/**", access: "write" },
      ],
    }),
  ).toBeNull();
  expect(editableKey("acme", key)).toBeNull();
  for (const [repo, runtime] of [
    ["", "dev"],
    ["app", " "],
    ["app", "**"],
    ["app/dev", ""],
  ])
    expect(() => keyPath("acme", false, repo, runtime)).toThrow();
});

it("never displays an issued key with a different owner, scope or longer lifetime", async () => {
  const api = new PlutoApi("https://fixture.invalid");
  const userEmail = "owner@example.invalid";
  const me = {
    token: {
      id: "session-id01",
      org: "acme",
      userEmail,
      service: null,
      expiresAt: null,
      scopes: [{ path: "acme/_session", access: "read" as const }],
    },
    identityEmail: userEmail,
    grants: [],
    orgs: ["acme"],
  };
  const input = {
    label: "test",
    scopes: [{ path: "acme/app/dev/**", access: "read" as const }],
    expiresSeconds: 3600,
  };
  const createdAt = Date.now();
  const record = {
    ...key,
    id: "local_key-01",
    scopes: input.scopes,
    createdAt,
    expiresAt: createdAt + 3600000,
  };
  const token = `plt_${record.id}_${"x".repeat(32)}`;
  const request = vi.spyOn(api, "request");
  request.mockResolvedValueOnce({ record, token });
  expect((await api.createToken(me, input)) === token).toBe(true);
  for (const change of [
    { expiresAt: null },
    { expiresAt: record.expiresAt + 1 },
    { revokedAt: createdAt },
    { userEmail: "other@example.invalid" },
    { scopes: [{ path: "acme/**", access: "read" }] },
    { scopes: [{ path: "acme/app/dev/**", access: "write" }] },
    { id: "different-01" },
  ]) {
    request.mockResolvedValueOnce({ record: { ...record, ...change }, token });
    const shown = await api.createToken(me, input).then(
      () => true,
      () => false,
    );
    expect(shown).toBe(false);
  }
  request.mockClear();
  await expect(api.createToken({ ...me, authority: "tenancy" }, input)).rejects.toThrow(
    /Standalone/,
  );
  expect(request).not.toHaveBeenCalled();
});

it("warns about expiration and rotation without prompting for inactive keys", () => {
  expect(keyReminder(key, 90 * day)).toBeNull();
  expect(keyReminder(key, 91 * day)).toMatch(/rotation/);
  expect(keyReminder(key, 113 * day)).toMatch(/7 days/);
  expect(keyReminder(key, 120 * day)).toBeNull();
  expect(keyReminder({ ...key, expiresAt: null }, 10 * day)).toMatch(/expiring/);
  expect(keyReminder({ ...key, revokedAt: day }, 114 * day)).toBeNull();
});
