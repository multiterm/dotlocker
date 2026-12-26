import {
  authorize,
  ForbiddenError,
  isSessionCredential as isSessionToken,
  normalizePath,
  PlutoError,
  runtimePrefix,
  UnauthorizedError,
  type Access,
  type RuntimeScope,
} from "@dotlocker/shared";
import type { AuthStore } from "./auth-store.js";
import type { TokenRecord } from "./tokens.js";
import type { UserAuthority } from "./tenancy.js";

export type RequestToken = TokenRecord & { readonly authority?: UserAuthority };

export function authorizedUntil(token: RequestToken) {
  return Math.min(token.expiresAt ?? Infinity, token.authority?.expiresAt ?? Infinity);
}

export function checkDeadline(until: number | undefined) {
  if (until !== undefined && !(until > Date.now()))
    throw new UnauthorizedError("PLUTO_TOKEN_EXPIRED");
}

export { isSessionToken };

export async function requireAdminSession(auth: AuthStore, token: RequestToken, org: string) {
  if (org !== token.org || !token.userEmail || !isSessionToken(token)) throw new ForbiddenError();
  await auth.requireOrgAdmin(token.userEmail, org);
  if (token.authority && !(await token.authority.permits(org, `${org}/**`, "admin")))
    throw new ForbiddenError();
  checkDeadline(authorizedUntil(token));
}

export async function parseAndAuthorize(
  auth: AuthStore,
  token: RequestToken,
  rawPath: string,
  access: Access,
) {
  let parsed;
  try {
    parsed = normalizePath(rawPath);
  } catch (err) {
    if (err instanceof PlutoError) return err;
    throw err;
  }
  if (parsed.org !== token.org) return new ForbiddenError();
  const scopeAllowed = authorize(token.scopes, parsed.joined, access);
  let allowed = scopeAllowed;
  if (token.userEmail) {
    // Only session tokens delegate entirely to grants. A user key needs both.
    allowed =
      (isSessionToken(token) || scopeAllowed) &&
      (await auth.authorizeGrant(token.userEmail, parsed.joined, access));
    if (allowed && token.authority)
      allowed = await token.authority.permits(parsed.org, parsed.joined, access);
  }
  checkDeadline(authorizedUntil(token));
  return allowed ? parsed : new ForbiddenError();
}

// Scope matching is against a subtree, never a chosen child filename.
export function coversRuntime(token: TokenRecord, scope: RuntimeScope, access: Access) {
  const path = `${runtimePrefix(scope)}/**`;
  return (
    token.org === scope.org &&
    token.scopes.some((s) => s.path.endsWith("/**") && authorize([s], path, access))
  );
}

export async function requireRuntime(
  auth: AuthStore,
  token: RequestToken,
  scope: RuntimeScope,
  access: Access,
) {
  const prefix = runtimePrefix(scope);
  if (token.org !== scope.org || (!isSessionToken(token) && !coversRuntime(token, scope, access)))
    throw new ForbiddenError();
  if (token.userEmail && !(await auth.authorizeGrant(token.userEmail, prefix, access)))
    throw new ForbiddenError();
  if (token.authority && !(await token.authority.permits(scope.org, `${prefix}/**`, access)))
    throw new ForbiddenError();
  checkDeadline(authorizedUntil(token));
}
