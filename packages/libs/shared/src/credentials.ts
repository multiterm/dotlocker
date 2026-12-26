import { z } from "zod";
import { isValidOrgName } from "./path.js";
import { validateScopes, type TokenScope } from "./scope.js";

/** Shape only. The server must still authenticate the session and authorize the caller. */
export function isSessionCredential(row: {
  org: string;
  userEmail: string | null;
  service: string | null;
  scopes: readonly TokenScope[];
}) {
  return (
    !!row.userEmail &&
    !row.service &&
    row.scopes.length === 1 &&
    row.scopes[0]?.path === `${row.org}/_session` &&
    row.scopes[0].access === "read"
  );
}

// Project public metadata at both levels. Neither adapter fields nor the one-time
// issuance value are part of a listing, even inside a persisted scope object.
const timestamp = z.int().nonnegative();
export const credentialSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{12}$/),
    org: z.string().refine(isValidOrgName),
    label: z.string(),
    userEmail: z.string().min(1).nullable(),
    service: z.string().min(1).nullable(),
    scopes: z.array(z.object({ path: z.string(), access: z.enum(["read", "write"]) })),
    createdAt: timestamp,
    expiresAt: timestamp.nullable(),
    revokedAt: timestamp.nullable(),
  })
  .refine(({ scopes, org }) => {
    try {
      validateScopes(scopes, org);
      return true;
    } catch {
      return false;
    }
  });
export type CredentialMetadata = z.infer<typeof credentialSchema>;

export const credentialListSchema = z
  .object({
    tokens: z.array(credentialSchema),
    sessions: z.array(credentialSchema).default([]),
  })
  .refine(({ tokens, sessions }) => {
    const rows = [...tokens, ...sessions];
    return (
      !tokens.some(isSessionCredential) &&
      sessions.every(isSessionCredential) &&
      rows.every((row) => row.org === rows[0].org) &&
      new Set(rows.map((row) => row.id)).size === rows.length
    );
  });
