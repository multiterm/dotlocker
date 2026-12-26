import { afterEach, describe, expect, test, vi } from "vitest";
import { userAuthority } from "../src/tenancy.js";
import { application, mockAuthority, origin, proof, subject } from "./authority-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const path = "acme/app/dev/config.env";

describe("application-scoped Tenancy authorization", () => {
  test("does not contact either authority without a dedicated private app binding", async () => {
    const { fetcher } = mockAuthority();
    vi.stubEnv("TENANCY_SERVICE_TOKEN", "legacy-verifier-" + "a".repeat(32));
    for (const value of [
      undefined,
      "",
      " ".repeat(40),
      "tnk_" + "a".repeat(43),
      process.env.TENANCY_SERVICE_TOKEN,
      process.env.TENANCY_DOTLOCKER_SERVICE_TOKEN,
    ]) {
      vi.stubEnv("TENANCY_APPLICATION_TOKEN", value);
      await expect(userAuthority(proof)).rejects.toMatchObject({ status: 503 });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("never downgrades human authorization to shadow comparisons or another origin", async () => {
    const { fetcher } = mockAuthority();
    for (const mode of ["off", "shadow", "enforc", ""]) {
      vi.stubEnv("DOTLOCKER_TENANCY_MODE", mode);
      await expect(userAuthority(proof)).rejects.toMatchObject({ status: 503 });
    }
    vi.stubEnv("DOTLOCKER_TENANCY_MODE", "enforce");
    for (const override of [
      "https://candidate.invalid",
      origin + "?bad",
      origin + "@other.invalid",
      "",
    ]) {
      vi.stubEnv("TENANCY_API_URL", override);
      await expect(userAuthority(proof)).rejects.toMatchObject({ status: 503 });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("verifies the human first; only verified proof and app authentication go to v2", async () => {
    const { fetcher } = mockAuthority();
    vi.stubEnv("TENANCY_API_URL", origin + "/");
    const actor = await userAuthority(proof, subject);
    expect(await actor.permits("acme", path, "read")).toBe(true);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "https://api.keyname.dev/v1/token/verify",
      origin + "/v2/organizations",
      origin + "/v2/organizations/org-one/projects",
      origin + "/v2/authorize",
    ]);
    expect(new Headers(fetcher.mock.calls[0][1].headers).has("x-tenancy-application-token")).toBe(
      false,
    );
    expect(JSON.parse(String(fetcher.mock.calls[3][1].body))).toEqual({
      organizationId: "org-one",
      projectId: "project-one",
      service: "dotlocker",
      permission: "dotlocker:read",
      resource: { path },
    });
    expect(await actor.permits("acme", "beta/app/dev/config.env", "read")).toBe(false);
    expect(await actor.permits("acme", "acme/unknown/dev/config.env", "read")).toBe(false);
    expect(await actor.permits("acme", "acme/**", "write")).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(actor)).not.toContain(proof);
    expect(JSON.stringify(actor)).not.toContain(application);
  });

  test("fails closed for denial, stale and mismatched decision evidence without logging the upstream reason", async () => {
    const { authority } = mockAuthority();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const actor = await userAuthority(proof);
    for (const patch of [
      { allowed: false, reason: proof },
      { expiresAt: 1 },
      { application: "herald" },
      { scope: "shared" },
      { projectId: "other" },
      { organizationId: "org-two" },
      { role: "owner" },
      { source: null },
      { service: "herald" },
      { subject: "usr_other" },
      { permission: "dotlocker:read" },
      { resource: { path: "acme/app/prod/config.env" } },
      { audience: "other" },
    ]) {
      const before = authority.decision;
      authority.decision = Object.assign({}, before, patch);
      expect(await actor.permits("acme", path, "write")).toBe(false);
      authority.decision = before;
    }
    expect(warning).not.toHaveBeenCalled();
  });

  test("rejects expired, unbounded or differently targeted Keyname proof before calling Tenancy", async () => {
    const { authority, fetcher } = mockAuthority();
    for (const patch of [
      { expiresAt: null },
      { audience: "another" },
      { aud: "another" },
      { application: "another" },
      { userEmailVerified: false },
    ]) {
      const before = authority.token;
      authority.token = Object.assign({}, before, patch);
      await expect(userAuthority(proof)).rejects.toMatchObject({ status: 401 });
      expect(fetcher.mock.calls.every(([url]) => url.startsWith("https://api.keyname.dev/"))).toBe(
        true,
      );
      authority.token = before;
    }
  });

  test("unavailable or malformed authority results cannot fall back to local grants", async () => {
    const { authority, fetcher } = mockAuthority();
    const actor = await userAuthority(proof);
    authority.offline = true;
    await expect(actor.permits("acme", path, "read")).rejects.toMatchObject({ status: 503 });
    for (const response of [
      new Response(null, { status: 302 }),
      new Response("not-json"),
      new Response("a".repeat(524289)),
    ]) {
      fetcher.mockResolvedValueOnce(response);
      await expect(userAuthority(proof)).rejects.toMatchObject({ status: 503 });
    }
  });

  test("credentials from other flows are not forwarded as user proof", async () => {
    const { fetcher } = mockAuthority();
    for (const forbidden of [
      application,
      process.env.TENANCY_DOTLOCKER_SERVICE_TOKEN!,
      "tnk_fixture",
      "plt_fixture",
    ]) {
      await expect(userAuthority(forbidden)).rejects.toMatchObject({ status: 401 });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("rejects ambiguous ID aliases before contacting an authority", async () => {
    const { fetcher } = mockAuthority();
    vi.stubEnv(
      "DOTLOCKER_TENANCY_PROJECTS",
      '{"acme/app":"project-one","beta/other":"project-one"}',
    );
    await expect(userAuthority(proof)).rejects.toMatchObject({ status: 503 });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
