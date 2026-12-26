import { vi } from "vitest";

export const email = "operator@example.invalid";
export const subject = "usr_fixture";
export const proof = "keyname-access-token";
export const application = "fixture-app-" + "a".repeat(32);
export const origin = "https://tenancy.keyname.dev";
export const humanHeaders = { authorization: `Bearer ${proof}` };

export function mockAuthority() {
  vi.stubEnv("DOTLOCKER_TENANCY_MODE", "enforce");
  vi.stubEnv("TENANCY_APPLICATION_TOKEN", application);
  vi.stubEnv("TENANCY_DOTLOCKER_SERVICE_TOKEN", "fixture-verifier-" + "v".repeat(32));
  vi.stubEnv("DOTLOCKER_TENANCY_ORGANIZATIONS", '{"acme":"org-one","beta":"org-two"}');
  vi.stubEnv("DOTLOCKER_TENANCY_PROJECTS", '{"acme/app":"project-one"}');
  const authority = {
    token: {
      id: "identity-one",
      userEmail: email,
      subject,
      principalType: "user",
      expiresAt: Date.now() + 120_000,
      revokedAt: null as number | null,
    },
    scope: "application",
    application: "dotlocker",
    organizations: [{ id: "org-one", role: "admin", status: "active" }],
    projects: [{ id: "project-one", organizationId: "org-one", status: "active" }],
    decision: {
      allowed: true,
      decisionId: "decision-one",
      role: "admin",
      reason: "organization-role",
      source: { type: "organization-membership", id: "member-one" },
      expiresAt: Date.now() + 30_000,
    },
    offline: false,
  };
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (init.redirect !== "error" || init.cache !== "no-store" || !init.signal)
      throw new Error("unsafe authority request");
    if (url === "https://api.keyname.dev/v1/token/verify" && init.method === "POST") {
      if (JSON.parse(String(init.body)).token !== proof) return new Response(null, { status: 401 });
      return Response.json({ token: authority.token });
    }
    const headers = new Headers(init.headers);
    if (
      headers.get("authorization") !== humanHeaders.authorization ||
      headers.get("x-tenancy-application") !== "dotlocker" ||
      headers.get("x-tenancy-application-token") !== application ||
      headers.has("x-tenancy-service") ||
      headers.has("origin") ||
      authority.offline
    )
      throw new Error("authority rejected request");
    const envelope = { scope: authority.scope, application: authority.application };
    if (url === origin + "/v2/organizations")
      return Response.json({ ...envelope, organizations: authority.organizations });
    if (url === origin + "/v2/organizations/org-one/projects")
      return Response.json({ ...envelope, projects: authority.projects });
    if (url === origin + "/v2/authorize" && init.method === "POST")
      return Response.json(authority.decision);
    throw new Error("unexpected authority request");
  });
  vi.stubGlobal("fetch", fetcher);
  return { authority, fetcher };
}
