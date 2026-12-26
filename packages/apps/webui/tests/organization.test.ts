import { afterEach, expect, it, vi } from "vitest";
import { PlutoApi, type MeResponse } from "../src/lib/api";
import {
  openSession,
  sessionBinding,
  switchOrganization,
  verifiedSession,
} from "../src/lib/organization";

const email = "owner@example.invalid";
const expiresAt = Date.now() + 60_000;
function session(org = "acme"): MeResponse {
  return {
    authority: "tenancy",
    subject: "user-test",
    identityEmail: email,
    token: {
      id: "session-id01",
      org,
      service: null,
      userEmail: email,
      scopes: [{ path: `${org}/_session`, access: "read" }],
      expiresAt,
    },
    orgs: ["acme", "other"],
    grants: [
      {
        kind: "runtime",
        email,
        org,
        repo: "portal",
        runtime: "dev",
        access: "write",
        createdAt: 1,
      },
    ],
  };
}
const api = new PlutoApi("https://fixture.invalid");
const change = { previous: sessionBinding(session()), requested: "other", create: false };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("binds interactive sessions to the current organization, owner, authority and lifetime", () => {
  const me = session("other");
  const {
    token,
    grants: [grant],
  } = me;
  const check = (response: MeResponse) => verifiedSession(response, "other", change.previous);
  expect(check(me).grants.map((g) => g.access)).toEqual(["write"]);
  for (const invalid of [
    session(),
    { ...me, orgs: [] },
    { ...me, orgs: ["other", "other"] },
    { ...me, orgs: ["other", "not/a/name"] },
    { ...me, authority: undefined, subject: undefined },
    { ...me, subject: "foreign" },
    { ...me, identityEmail: "foreign@example.invalid" },
    { ...me, token: { ...token, id: "session-id02" } },
    { ...me, token: { ...token, expiresAt: expiresAt + 1 } },
    { ...me, grants: [{ ...grant, org: "acme" }] },
    { ...me, grants: [{ ...grant, email: "foreign@example.invalid" }] },
    { ...me, grants: [{ ...grant, repo: ".." }] },
    { ...me, grants: [{ ...grant, runtime: null }] },
  ])
    expect(() => check(invalid)).toThrow(/verify/);
});

it("rejects expired, malformed and non-interactive sessions even without a prior binding", () => {
  const me = session();
  for (const invalid of [
    { ...me, subject: undefined },
    { ...me, subject: "malformed subject" },
    { ...me, authority: undefined },
    { ...me, identityEmail: "invalid", token: { ...me.token, userEmail: "invalid" }, grants: [] },
    { ...me, token: { ...me.token, id: "bad" } },
    { ...me, token: { ...me.token, expiresAt: Date.now() - 1 } },
    { ...me, token: { ...me.token, expiresAt: null } },
    { ...me, token: { ...me.token, revokedAt: Date.now() } },
    { ...me, token: { ...me.token, scopes: [{ path: "acme/**", access: "read" as const }] } },
    {
      ...me,
      token: { ...me.token, scopes: [{ path: "acme/_session", access: "write" as const }] },
    },
    {
      ...me,
      token: { ...me.token, scopes: [{ path: "other/_session", access: "read" as const }] },
    },
  ])
    expect(() => verifiedSession(invalid)).toThrow(/verify/);
});

it("keeps independent project permissions rather than accepting scoped admin shortcuts", () => {
  const me = session();
  const grant = me.grants[0];
  const independent = [{ ...grant, access: "read" as const }, grant];
  expect(verifiedSession({ ...me, grants: independent }).grants).toEqual(independent);
  const grants = [{ ...grant, access: "admin" as const }];
  expect(() => verifiedSession({ ...me, grants })).toThrow(/verify/);
  expect(
    verifiedSession({ ...me, grants, authority: undefined, subject: undefined }).grants,
  ).toEqual(grants);
});

it("does not accept a different organization or standalone downgrade after Keyname login", async () => {
  const login = { userEmail: email, org: "acme", orgs: ["acme", "other"], expiresAt };
  const current = vi.spyOn(api, "me").mockResolvedValue(session());
  await expect(openSession(api, login)).resolves.toEqual(session());
  await expect(openSession(api, { ...login, org: "other" })).rejects.toThrow();
  await expect(
    openSession(api, { ...login, userEmail: "someone@example.invalid" }),
  ).rejects.toThrow();
  current.mockResolvedValue({ ...session(), subject: undefined, authority: undefined });
  await expect(openSession(api, login)).rejects.toThrow();
});

it("never submits unlisted switch targets or scoped creation requests", async () => {
  const send = vi.spyOn(api, "request").mockRejectedValue(new Error());
  for (const create of [true, false]) {
    await expect(
      switchOrganization(api, session(), { ...change, requested: "unlisted", create }),
    ).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});

it("will not commit a switch when either response changes session or organization", async () => {
  const target = session("other");
  const foreign = { ...target, token: { ...target.token, id: "session-id02" } };
  const switched = vi.spyOn(api, "switchOrg").mockResolvedValue(target);
  const current = vi.spyOn(api, "me").mockResolvedValue(target);
  for (const invalid of [foreign, session(), { ...target, orgs: ["acme"] }]) {
    switched.mockResolvedValueOnce(invalid);
    current.mockClear();
    await expect(switchOrganization(api, session(), change)).rejects.toThrow();
    expect(current).not.toHaveBeenCalled();
    current.mockResolvedValueOnce(invalid);
    await expect(switchOrganization(api, session(), change)).rejects.toThrow();
  }
  current.mockResolvedValue({ ...target, grants: [] });
  expect((await switchOrganization(api, session(), change)).grants).toEqual([]);
});

it("does not send queued scope changes if retired while obtaining user proof", async () => {
  const controller = new AbortController();
  const scoped = new PlutoApi("https://fixture.invalid", undefined, controller.signal);
  const proof = Promise.withResolvers<string>();
  const getAccessToken = vi.fn(() => proof.promise);
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  vi.stubGlobal("window", { Keyname: { ready: Promise.resolve(), getAccessToken } });
  const pending = switchOrganization(scoped, session(), change);
  await expect.poll(() => getAccessToken.mock.calls.length).toBe(1);
  controller.abort();
  proof.resolve("fixture-only");
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(send).not.toHaveBeenCalled();
});
