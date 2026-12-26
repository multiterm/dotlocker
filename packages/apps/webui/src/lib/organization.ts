import {
  credentialSchema,
  isSessionCredential,
  isValidOrgName,
  isValidSegment,
} from "@dotlocker/shared";
import type { GrantRecord, LoginResponse, MeResponse, PlutoApi } from "./api";

// Keep only the binding needed for comparison while the prior view is retired.
export function sessionBinding({ token, authority, subject }: MeResponse) {
  const { id, org, userEmail, expiresAt } = token;
  return { id, org, userEmail, expiresAt, authority, subject };
}

type Binding = ReturnType<typeof sessionBinding>;

function validGrant(grant: GrantRecord, { token, authority }: MeResponse) {
  if (
    !grant ||
    grant.org !== token.org ||
    grant.email !== token.userEmail ||
    !Number.isSafeInteger(grant.createdAt) ||
    grant.createdAt < 0 ||
    !["admin", "read", "write"].includes(grant.access)
  )
    return false;
  if (grant.kind === "org")
    return grant.repo === null && grant.runtime === null && grant.access === "admin";
  // The scoped server intersects project grants with read and write separately.
  if (authority && grant.access === "admin") return false;
  if (!grant.repo || !isValidSegment(grant.repo)) return false;
  return grant.kind === "repo"
    ? grant.runtime === null
    : grant.kind === "runtime" && !!grant.runtime && isValidSegment(grant.runtime);
}

function sameSession(me: MeResponse, prior: Binding) {
  return (
    me.token.id === prior.id &&
    me.token.userEmail === prior.userEmail &&
    me.token.expiresAt === prior.expiresAt &&
    me.authority === prior.authority &&
    me.subject === prior.subject
  );
}

function validAuthority({ authority, subject, token }: MeResponse) {
  if (authority === undefined) return subject === undefined;
  return (
    authority === "tenancy" &&
    typeof subject === "string" &&
    /^[A-Za-z0-9:_-]{1,256}$/.test(subject) &&
    token.expiresAt !== null
  );
}

// /me can also describe a product key. Only an interactive session with its
// own visible grants and explicit current membership can open the dashboard.
export function verifiedSession(me: MeResponse, requested?: string, prior?: Binding) {
  const token = me?.token;
  if (
    !token ||
    !credentialSchema.shape.id.safeParse(token.id).success ||
    typeof token.userEmail !== "string" ||
    token.userEmail.length > 320 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(token.userEmail) ||
    token.userEmail !== me.identityEmail ||
    token.service !== null ||
    ("revokedAt" in token && token.revokedAt !== null) ||
    !credentialSchema.shape.scopes.safeParse(token.scopes).success ||
    !isSessionCredential(token) ||
    (token.expiresAt !== null &&
      (!Number.isSafeInteger(token.expiresAt) || token.expiresAt <= Date.now())) ||
    !validAuthority(me) ||
    !Array.isArray(me.orgs) ||
    !me.orgs.every(isValidOrgName) ||
    new Set(me.orgs).size !== me.orgs.length ||
    !me.orgs.includes(token.org) ||
    !Array.isArray(me.grants) ||
    !me.grants.every((grant) => validGrant(grant, me)) ||
    (requested !== undefined && token.org !== requested) ||
    (prior && !sameSession(me, prior))
  )
    throw new Error("Could not verify the organization session.");
  return me;
}

export async function openSession(api: PlutoApi, login?: LoginResponse) {
  const me = verifiedSession(await api.me(), login?.org);
  if (
    login !== undefined &&
    (!login ||
      me.authority !== "tenancy" ||
      login.org !== me.token.org ||
      login.userEmail !== me.token.userEmail ||
      login.expiresAt !== me.token.expiresAt ||
      !Array.isArray(login.orgs) ||
      !login.orgs.includes(me.token.org))
  )
    throw new Error("Could not verify sign-in.");
  return me;
}

export interface OrganizationChange {
  previous: Binding;
  requested: string;
  create: boolean;
}

export async function switchOrganization(
  api: PlutoApi,
  current: MeResponse,
  change: OrganizationChange,
) {
  const { requested, previous, create } = change;
  verifiedSession(current, previous.org, previous);
  const listed = current.orgs.includes(requested);
  if (
    !isValidOrgName(requested) ||
    requested === previous.org ||
    (create ? current.authority || listed : !listed)
  )
    throw new Error("Organization unavailable.");
  if (create && (await api.createOrganization(requested)).org !== requested)
    throw new Error("Could not confirm organization creation.");
  // A successful POST does not prove which scope the current cookie will use.
  // Never display its grants; the independent read may have different permissions.
  verifiedSession(await api.switchOrg(requested), requested, previous);
  return verifiedSession(await api.me(), requested, previous);
}
