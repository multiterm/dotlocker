import {
  credentialListSchema,
  credentialSchema,
  isSessionCredential,
  parseContract,
  type TokenScope,
} from "@dotlocker/shared";
import type { MeResponse } from "./api";

// A well-formed response can still refer to a different browser session.
// Never cache partial results if any row is outside the current authority.
export function verifiedCredentials(me: MeResponse, response: unknown) {
  const { tokens, sessions } = parseContract(credentialListSchema, response);
  const { org, userEmail, id } = me.token;
  const admin =
    !me.authority &&
    me.grants.some(
      (grant) => grant.org === org && grant.kind === "org" && grant.access === "admin",
    );
  if (
    [...tokens, ...sessions].some(
      (row) => row.org !== org || (!admin && row.userEmail !== userEmail),
    )
  )
    throw new Error("Unexpected credential owner or organization.");
  if (me.authority) {
    const current = sessions.find((row) => row.id === id);
    if (
      me.authority !== "tenancy" ||
      !me.subject ||
      tokens.length ||
      sessions.some((row) => row.label !== `keyname:${me.subject}`) ||
      !current ||
      current.revokedAt !== null ||
      current.expiresAt === null ||
      current.expiresAt <= Date.now()
    )
      throw new Error("Unexpected application session.");
  }
  return { tokens, sessions };
}

export interface KeyRequest {
  label: string;
  scopes: TokenScope[];
  expiresSeconds?: number;
  confirmBroadWrite?: boolean;
}

/** Only reveal the one-time value for the reviewed owner, access and lifetime.
 * The server calculates expiry before writing the row, so the stored lifetime
 * may be slightly shorter than requested, never longer. */
export function verifiedIssuance(
  me: MeResponse,
  input: KeyRequest,
  result: { token: unknown; record: unknown },
) {
  const record = parseContract(credentialSchema, result.record);
  const { createdAt, expiresAt, scopes } = record;
  const expectedLifetime =
    input.expiresSeconds === undefined
      ? expiresAt === null
      : expiresAt !== null &&
        expiresAt > createdAt &&
        expiresAt - createdAt <= input.expiresSeconds * 1000;
  if (
    !expectedLifetime ||
    record.org !== me.token.org ||
    record.userEmail !== me.token.userEmail ||
    record.service ||
    isSessionCredential(record) ||
    record.revokedAt !== null ||
    record.label !== input.label ||
    scopes.length !== input.scopes.length ||
    scopes.some(
      (scope, i) => scope.path !== input.scopes[i].path || scope.access !== input.scopes[i].access,
    ) ||
    typeof result.token !== "string" ||
    !/^plt_[A-Za-z0-9_-]{12}_[A-Za-z0-9_-]{32}$/.test(result.token) ||
    !result.token.startsWith(`plt_${record.id}_`)
  )
    throw new Error("Unexpected issued credential.");
  return result.token;
}
