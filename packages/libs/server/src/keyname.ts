import { ForbiddenError, UnauthorizedError } from "@dotlocker/shared";
import { z } from "zod";
import { authorityId, requestAuthority, targetFields, unavailable } from "./authority.js";

const user = z.object({
  ...targetFields,
  id: authorityId,
  userEmail: z.string().email(),
  userEmailVerified: z.literal(true).optional(),
  emailVerified: z.literal(true).optional(),
  principalType: z.literal("user"),
  subject: authorityId,
  expiresAt: z.int().positive(),
  revokedAt: z.null(),
});
export type KeynameSession = z.infer<typeof user>;

export function keynameIssuer(): string {
  const issuer = "https://api.keyname.dev";
  const configured = process.env.KEYNAME_ISSUER_URL;
  if (configured !== undefined && configured !== issuer && configured !== `${issuer}/`)
    unavailable();
  return issuer;
}

/** Core verifies the opaque auth.js proof. A session cookie, email, decoded
 * claim or locally issued token cannot stand in for a current human proof. */
export async function verifyKeynameSession(
  accessToken: string,
  fetcher: typeof fetch = fetch,
): Promise<KeynameSession> {
  if (
    !/^[\x21-\x7e]{1,8192}$/.test(accessToken) ||
    /^(tnk_|plt_)/.test(accessToken) ||
    [
      process.env.TENANCY_APPLICATION_TOKEN,
      process.env.TENANCY_DOTLOCKER_SERVICE_TOKEN,
      process.env.TENANCY_SERVICE_TOKEN,
    ].includes(accessToken)
  )
    throw new UnauthorizedError();
  try {
    const body = await requestAuthority(
      `${keynameIssuer()}/v1/token/verify`,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ token: accessToken }),
      },
      fetcher,
    );
    const result = z.object({ ...targetFields, token: user }).safeParse(body);
    if (!result.success || result.data.token.expiresAt <= Date.now()) throw new UnauthorizedError();
    return result.data.token;
  } catch (error) {
    if (error instanceof ForbiddenError) throw new UnauthorizedError();
    throw error;
  }
}
