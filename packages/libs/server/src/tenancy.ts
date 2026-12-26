import { ForbiddenError, UnauthorizedError, type Access } from "@dotlocker/shared";
import { z } from "zod";
import {
  applicationId,
  authorityId,
  credential,
  requestAuthority,
  scopeFields,
  tenancyBindings,
  tenancyOrigin,
  unavailable,
} from "./authority.js";
import { verifyKeynameSession } from "./keyname.js";

// There is no shadow/off escape hatch for a configured integration. Standalone
// installations without any authority bindings retain local product credentials.
export function requiresTenancy(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.NODE_ENV === "production" ||
    env.SANDBLOCKS_RUNTIME !== undefined ||
    env.SANDBLOCKS_ENVIRONMENT !== undefined ||
    env.KEYNAME_ISSUER_URL !== undefined ||
    Object.keys(env).some(
      (name) => name.startsWith("TENANCY_") || name.startsWith("DOTLOCKER_TENANCY_"),
    )
  );
}

const envelope = {
  ...scopeFields,
  scope: z.literal("application"),
  application: z.literal(applicationId),
  subject: authorityId.optional(),
};
const role = z.enum(["owner", "admin", "member", "viewer"]);
const organizations = z.object({
  ...envelope,
  organizations: z.array(
    z.object({ ...scopeFields, id: authorityId, role, status: z.literal("active") }),
  ),
});
const projects = z.object({
  ...envelope,
  projects: z.array(
    z.object({
      ...scopeFields,
      id: authorityId,
      organizationId: authorityId,
      status: z.enum(["active", "suspended"]),
    }),
  ),
});
const decision = z.object({
  ...scopeFields,
  organizationId: authorityId.optional(),
  projectId: authorityId.optional(),
  service: z.literal(applicationId).optional(),
  subject: authorityId.optional(),
  permission: z.string().optional(),
  resource: z.object({ path: z.string() }).optional(),
  allowed: z.literal(true),
  decisionId: authorityId,
  role,
  source: z.object({ type: z.literal("organization-membership"), id: authorityId }),
  expiresAt: z.number().int().positive(),
});

export interface UserAuthority {
  readonly subject: string;
  /** Earliest expiry of the proof and any positive decision used by this request. */
  readonly expiresAt: number;
  member(org: string): boolean;
  administrator(org: string): boolean;
  permits(org: string, path: string, access: Access | "admin"): Promise<boolean>;
}

/** One request only. Hold proof in a closure, never on a persisted principal,
 * cookie, shared cache or response. Organization and project names are local
 * selectors: only reviewed ID mappings can join them to the app namespace. */
export async function userAuthority(
  proof: string,
  expectedSubject?: string,
  fetcher: typeof fetch = fetch,
): Promise<UserAuthority> {
  const env = process.env;
  if (env.DOTLOCKER_TENANCY_MODE !== undefined && env.DOTLOCKER_TENANCY_MODE !== "enforce")
    unavailable();
  const base = tenancyOrigin(env) + "/v2";
  const appToken = credential(
    env.TENANCY_APPLICATION_TOKEN,
    env.TENANCY_DOTLOCKER_SERVICE_TOKEN,
    env.TENANCY_SERVICE_TOKEN,
  );
  const bindings = tenancyBindings(env);
  if (!bindings.organizations.size) unavailable();
  const identity = await verifyKeynameSession(proof, fetcher);
  if (expectedSubject !== undefined && expectedSubject !== identity.subject)
    throw new UnauthorizedError();
  let expiresAt = identity.expiresAt;
  const current = () => expiresAt > Date.now();
  const sameSubject = (subject?: string) => subject === undefined || subject === identity.subject;
  async function request(path: string, body?: object) {
    if (!current()) throw new UnauthorizedError();
    const result = await requestAuthority(
      base + path,
      {
        method: body ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${proof}`,
          "x-tenancy-application": applicationId,
          "x-tenancy-application-token": appToken,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      },
      fetcher,
    );
    if (!current()) throw new UnauthorizedError();
    return result;
  }
  const memberships = organizations.safeParse(await request("/organizations"));
  if (!memberships.success || !sameSubject(memberships.data.subject)) throw new ForbiddenError();
  const roles = new Map(memberships.data.organizations.map((row) => [row.id, row.role]));
  if (roles.size !== memberships.data.organizations.length) throw new ForbiddenError();
  const roleFor = (org: string) => roles.get(bindings.organizations.get(org) ?? "");
  const administrator = (org: string) =>
    current() && ["admin", "owner"].includes(roleFor(org) ?? "");
  const visible = new Map<string, Set<string>>();
  async function activeProject(organizationId: string, projectId: string) {
    if (!visible.has(organizationId)) {
      const result = projects.safeParse(
        await request(`/organizations/${encodeURIComponent(organizationId)}/projects`),
      );
      if (!result.success || !sameSubject(result.data.subject)) throw new ForbiddenError();
      const rows = result.data.projects;
      if (
        rows.some((row) => row.organizationId !== organizationId) ||
        new Set(rows.map((row) => row.id)).size !== rows.length
      )
        throw new ForbiddenError();
      visible.set(
        organizationId,
        new Set(rows.filter((row) => row.status === "active").map((row) => row.id)),
      );
    }
    return visible.get(organizationId)!.has(projectId);
  }
  return {
    subject: identity.subject,
    get expiresAt() {
      return expiresAt;
    },
    member: (org) => current() && roleFor(org) !== undefined,
    administrator,
    async permits(org, path, access) {
      const organizationId = bindings.organizations.get(org);
      const [pathOrg, repo] = path.split("/");
      if (!organizationId || org !== pathOrg || !roleFor(org) || !current()) return false;
      let projectId: string | undefined;
      if (access === "admin") {
        if (path !== `${org}/**` || !administrator(org)) return false;
      } else {
        projectId = bindings.projects.get(`${org}/${repo}`);
        if (!repo || !projectId || !(await activeProject(organizationId, projectId))) return false;
      }
      const permission = `dotlocker:${access}`;
      const result = decision.safeParse(
        await request("/authorize", {
          organizationId,
          projectId,
          service: applicationId,
          permission,
          resource: { path },
        }),
      );
      if (!result.success) return false;
      const row = result.data;
      if (
        !sameSubject(row.subject) ||
        row.role !== roleFor(org) ||
        row.expiresAt <= Date.now() ||
        (row.permission !== undefined && row.permission !== permission) ||
        (row.resource !== undefined && row.resource.path !== path) ||
        (row.organizationId !== undefined && row.organizationId !== organizationId) ||
        (row.projectId !== undefined && row.projectId !== projectId)
      )
        return false;
      expiresAt = Math.min(expiresAt, row.expiresAt);
      return true;
    },
  };
}
