import { ForbiddenError, UnauthorizedError } from "@dotlocker/shared";
import type { AuthStore } from "./auth-store.js";
import { isSessionToken, type RequestToken } from "./authorization.js";
import type { GrantRecord } from "./grants.js";
import { userAuthority, type UserAuthority } from "./tenancy.js";
import type { TokenRecord } from "./tokens.js";

/** Cookie identifies the local session; independent current proof identifies
 * the human. Neither can substitute for the other, or for a machine key. */
export async function bindHuman(
  auth: AuthStore,
  session: TokenRecord,
  proof: string,
  route: string,
  method: string,
): Promise<RequestToken> {
  if (!session.userEmail || !isSessionToken(session) || !proof) throw new UnauthorizedError();
  const subject = await auth.keynameIdentity(session.userEmail);
  if (
    !subject ||
    session.label !== `keyname:${subject}` ||
    (await auth.boundKeynameUser(subject))?.email !== session.userEmail
  )
    throw new UnauthorizedError();
  const authority = await userAuthority(proof, subject);
  if (session.expiresAt === null || session.expiresAt <= Date.now()) throw new UnauthorizedError();
  if (!authority.member(session.org) || !(await auth.hasAnyGrant(session.userEmail, session.org)))
    throw new ForbiddenError();
  // Local provisioning, key creation and membership changes are not the
  // application-scoped management protocol. Never mirror them into Tenancy.
  if (
    route === "/v1/orgs" ||
    route.startsWith("/v1/users") ||
    (route.startsWith("/v1/grants") && method !== "GET") ||
    (route.startsWith("/v1/tokens") && method !== "GET" && method !== "DELETE")
  )
    throw new ForbiddenError();
  return { ...session, authority };
}

export async function accessibleOrgs(auth: AuthStore, email: string, authority?: UserAuthority) {
  const local = await auth.accessibleOrgs(email);
  return authority ? local.filter((org) => authority.member(org)) : local;
}

// Do not expose a grant in a different application or advertise a local admin
// as an effective one when the authority permits only a subset of operations.
async function visibleGrants(
  auth: AuthStore,
  email: string,
  org: string,
  authority?: UserAuthority,
) {
  const local = await auth.listUserGrants(email, org);
  if (!authority) return local;
  const visible: GrantRecord[] = [];
  for (const grant of local) {
    if (grant.org !== org) continue;
    if (grant.kind === "org") {
      if (await authority.permits(org, `${org}/**`, "admin")) visible.push(grant);
      continue;
    }
    const path = [org, grant.repo, grant.runtime, "**"].filter(Boolean).join("/");
    for (const access of ["read", "write"] as const) {
      if (
        (grant.access === access || grant.access === "admin") &&
        (await authority.permits(org, path, access))
      )
        visible.push({ ...grant, access });
    }
  }
  return visible;
}

export async function sessionInfo(auth: AuthStore, token: RequestToken) {
  const { id, org, userEmail, service, scopes, expiresAt, authority } = token;
  // A user-owned API key is not an interactive session. Its path scopes do not
  // confer the right to enumerate the owner's memberships or wider grants.
  const session = userEmail && isSessionToken(token);
  return {
    token: { id, org, userEmail, service, scopes, expiresAt },
    ...(authority ? { authority: "tenancy", subject: authority.subject } : {}),
    identityEmail: userEmail ?? undefined,
    orgs: session ? await accessibleOrgs(auth, userEmail, authority) : userEmail ? [org] : [],
    grants: session ? await visibleGrants(auth, userEmail, org, authority) : [],
  };
}
