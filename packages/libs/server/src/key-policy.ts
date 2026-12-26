import {
  broadWrite,
  ForbiddenError,
  InvalidScopeError,
  validateScopes,
  type TokenScope,
} from "@dotlocker/shared";
import { z } from "zod";
import type { AuthStore } from "./auth-store.js";
import { isSessionToken, type RequestToken } from "./authorization.js";
import { accessAllows, type GrantRecord } from "./grants.js";

// Reserved session labels bind verified subjects. Reject terminal control and
// bidi formatting characters before labels reach any inventory or audit surface.
export const standaloneLabel = z
  .string()
  .max(256)
  .refine(
    (value) => !/^keyname:/i.test(value.trimStart()) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value),
  );

const permissions = z.strictObject({
  scopes: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(1024),
        access: z.enum(["read", "write"]),
      }),
    )
    .min(1)
    .max(64),
  confirmBroadWrite: z.boolean().optional(),
});
const issuance = permissions.extend({
  label: standaloneLabel.optional(),
  expiresSeconds: z.number().int().positive().max(315360000).optional(),
});

export function requireBroadWriteConfirmation(confirmed: unknown) {
  if (confirmed !== true) throw new InvalidScopeError("confirm the broad write", "");
}

export function reviewKeyScopes(org: string, scopes: readonly TokenScope[], confirmed: unknown) {
  validateScopes(scopes, org);
  if (scopes.some((s) => s.path === `${org}/_session`)) throw new ForbiddenError();
  if (scopes.some(broadWrite)) requireBroadWriteConfirmation(confirmed);
}

/** Issuance is not a single-file read. Check coverage at the grant's own level:
 * a grant for a literal '_' cannot prove access to an entire subtree. */
export function requireKeyGrants(scopes: readonly TokenScope[], grants: readonly GrantRecord[]) {
  for (const scope of scopes) {
    const [org, repo, runtime] = scope.path.split("/");
    const covered = grants.some((grant) => {
      if (grant.org !== org || !accessAllows(grant.access, scope.access)) return false;
      if (grant.kind === "org") return grant.access === "admin";
      if (repo.includes("*") || grant.repo !== repo) return false;
      return (
        grant.kind === "repo" ||
        (grant.kind === "runtime" &&
          !!runtime &&
          !runtime.includes("*") &&
          grant.runtime === runtime)
      );
    });
    if (!covered) throw new ForbiddenError();
  }
}

export async function reviewedKeyRequest(
  auth: AuthStore,
  actor: RequestToken,
  input: unknown,
  owner?: string,
) {
  if (actor.authority || !actor.userEmail || !isSessionToken(actor)) throw new ForbiddenError();
  const parsed = (owner ? permissions : issuance).safeParse(input);
  if (!parsed.success) throw new InvalidScopeError("invalid key request", "");
  const data: z.infer<typeof issuance> = parsed.data;
  reviewKeyScopes(actor.org, data.scopes, data.confirmBroadWrite);
  requireKeyGrants(data.scopes, await auth.listUserGrants(actor.userEmail, actor.org));
  if (owner && owner !== actor.userEmail)
    requireKeyGrants(data.scopes, await auth.listUserGrants(owner, actor.org));
  return data;
}
