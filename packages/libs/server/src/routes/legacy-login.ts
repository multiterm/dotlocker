import { ForbiddenError, isValidOrgName } from "@dotlocker/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuthStore } from "../auth-store.js";
import type { AuthMutations } from "../auth-mutations.js";
import { isValidEmail } from "../users.js";
import { standaloneLabel } from "../key-policy.js";
import { checkDeadline } from "../authorization.js";

const orgName = z.string().refine(isValidOrgName);
const sessionOptions = z.object({
  org: orgName.optional(),
  label: standaloneLabel.optional(),
  expiresSeconds: z
    .int()
    .min(1)
    .max(12 * 60 * 60)
    .default(12 * 60 * 60),
});
const login = sessionOptions.extend({
  email: z.string().refine(isValidEmail),
  password: z.string().min(1),
  totp: z.string().optional(),
});
const proxy = sessionOptions.extend({ org: orgName });

/** Compatibility entry points are intentionally not Keyname provisioning APIs. */
export function legacyLoginRoutes(
  app: FastifyInstance,
  auth: AuthStore,
  writes: AuthMutations,
  scoped: boolean,
  setCookies: (reply: FastifyReply, token: string, id: string, expiresAt: number) => void,
) {
  const enabled = () =>
    !scoped &&
    (process.env.DOTLOCKER_ENABLE_LEGACY_AUTH ?? process.env.PLUTO_ENABLE_LEGACY_AUTH) === "true";
  async function issue(
    req: FastifyRequest,
    email: string,
    org: string,
    options: z.infer<typeof sessionOptions>,
    kind: "tailscale" | "login",
  ) {
    if ((await auth.keynameIdentity(email)) || !(await auth.hasAnyGrant(email, org)))
      throw new ForbiddenError();
    const expiresAt = Date.now() + options.expiresSeconds * 1000;
    const grants = await auth.listUserGrants(email, org);
    checkDeadline(expiresAt);
    const { plaintext, record } = await writes.mintToken(
      {
        org,
        scopes: [{ path: `${org}/_session`, access: "read" }],
        label: options.label ?? `${kind}:${email}`,
        expiresAt,
        userEmail: email,
      },
      (tokenId) => ({
        org,
        tokenId,
        action: "auth",
        path: kind,
        status: 200,
        ip: req.ip,
        authorizedUntil: expiresAt,
      }),
    );
    return { token: plaintext, tokenId: record.id, expiresAt, grants };
  }

  app.post("/v1/auth/tailscale", async (req, reply) => {
    if (
      !enabled() ||
      (process.env.DOTLOCKER_TRUST_TAILSCALE_HEADERS ??
        process.env.PLUTO_TRUST_TAILSCALE_HEADERS) !== "true"
    )
      return reply.code(404).send({ error: "PLUTO_NOT_FOUND" });
    const result = proxy.safeParse(req.body);
    const primary = req.headers["tailscale-user-login"],
      alternate = req.headers["x-webauth-user"];
    const header = primary ?? alternate;
    if (
      !result.success ||
      typeof header !== "string" ||
      header.includes(",") ||
      !isValidEmail(header) ||
      (primary !== undefined && alternate !== undefined && primary !== alternate)
    )
      return reply.code(400).send({ error: "PLUTO_INVALID_PATH" });
    const userEmail = header.toLowerCase();
    return {
      ...(await issue(req, userEmail, result.data.org, result.data, "tailscale")),
      userEmail,
    };
  });

  app.post("/v1/auth/login", async (req, reply) => {
    if (!enabled()) return reply.code(410).send({ error: "PLUTO_KEYNAME_AUTH_REQUIRED" });
    const result = login.safeParse(req.body);
    if (!result.success) return reply.code(400).send({ error: "PLUTO_INVALID_PATH" });
    const body = result.data;
    const user = await auth.assertPassword(body.email, body.password);
    if (user.verifiedAt === null) return reply.code(401).send({ error: "PLUTO_EMAIL_UNVERIFIED" });
    if (
      (await auth.isTotpEnabled(user.email)) &&
      !(await auth.verifyTotp(user.email, body.totp ?? ""))
    )
      return reply.code(401).send({ error: "PLUTO_INVALID_TOKEN", mfaRequired: true });
    const orgs = await auth.accessibleOrgs(user.email);
    const org = body.org ?? orgs[0];
    if (!org) throw new ForbiddenError();
    const session = await issue(req, user.email, org, body, "login");
    setCookies(reply, session.token, session.tokenId, session.expiresAt);
    return { ...session, user, org, orgs };
  });
}
