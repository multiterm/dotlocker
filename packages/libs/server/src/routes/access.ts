import { randomBytes } from "node:crypto";
import { InvalidPathError, isValidOrgName, isValidSegment } from "@dotlocker/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuditWrite } from "../audit.js";
import type { AuthMutations } from "../auth-mutations.js";
import type { AuthStore } from "../auth-store.js";
import { authorizedUntil, requireAdminSession } from "../authorization.js";
import type { GrantAccess } from "../grants.js";
import { requireBroadWriteConfirmation } from "../key-policy.js";
import { isValidEmail } from "../users.js";

interface Subject {
  email: string;
  org?: string;
  repo?: string | null;
  runtime?: string | null;
  access?: GrantAccess;
  confirmBroadWrite?: boolean;
}

export function accessRoutes(app: FastifyInstance, auth: AuthStore, writes: AuthMutations) {
  async function subject(req: FastifyRequest<{ Body: Subject }>) {
    const token = req.token!;
    const org = req.body?.org ?? token.org;
    await requireAdminSession(auth, token, org);
    const { email, repo, runtime, access } = req.body ?? {};
    if (
      typeof email !== "string" ||
      !isValidEmail(email) ||
      (repo != null && (typeof repo !== "string" || !isValidSegment(repo))) ||
      (runtime != null && (!repo || typeof runtime !== "string" || !isValidSegment(runtime)))
    )
      throw new InvalidPathError("invalid grant subject", "");
    const event = (action: "user" | "grant", path: string, status = 200): AuditWrite => ({
      authorizedUntil: authorizedUntil(token),
      org,
      action,
      path,
      status,
      ip: req.ip,
      tokenId: token.id,
    });
    return { org, email: email.toLowerCase(), repo, runtime, access, event };
  }

  app.post<{ Body: Subject }>("/v1/users", async (req) => {
    const { email, event } = await subject(req);
    const user = await writes.createUser(
      { email, password: randomBytes(48).toString("base64url"), verified: true },
      event("user", email),
    );
    return { user };
  });
  app.post<{ Body: Subject }>("/v1/users/verify", async (req) => {
    const { email, event } = await subject(req);
    return { user: await writes.verifyUserEmail(email, event("user", email)) };
  });
  for (const action of ["setup", "enable"]) {
    app.post(`/v1/mfa/totp/${action}`, async (_req, reply) =>
      reply.code(410).send({ error: "PLUTO_KEYNAME_AUTH_REQUIRED" }),
    );
  }

  app.get<{ Params: { org: string } }>("/v1/grants/:org", async (req) => {
    const { org } = req.params;
    if (!isValidOrgName(org)) throw new InvalidPathError("invalid organization", "");
    await requireAdminSession(auth, req.token!, org);
    return { grants: await auth.listOrgGrants(org) };
  });
  app.delete<{ Body: Subject }>("/v1/grants", async (req, reply) => {
    const { email, org, repo, runtime, event } = await subject(req);
    const path = [org, repo, runtime, email].filter(Boolean).join("/");
    await writes.revokeGrant({ email, org, repo, runtime }, event("grant", path, 204));
    return reply.code(204).send();
  });
  app.post<{ Body: Subject }>("/v1/grants/org-admin", async (req) => {
    const { email, org, repo, runtime, access, event } = await subject(req);
    if (repo != null || runtime != null || (access != null && access !== "admin"))
      throw new InvalidPathError("unexpected organization grant selector", "");
    requireBroadWriteConfirmation(req.body.confirmBroadWrite);
    const grant = await writes.grantOrgAdmin(email, org, event("grant", `${org}/${email}`));
    return { grant };
  });
  app.post<{ Body: Subject }>("/v1/grants/repo", async (req) => {
    const { email, org, repo, runtime, access, event } = await subject(req);
    if (!repo || !access || runtime != null)
      throw new InvalidPathError("invalid repository grant", "");
    if (access !== "read") requireBroadWriteConfirmation(req.body.confirmBroadWrite);
    const grant = await writes.grantRepo(
      { email, org, repo, access },
      event("grant", `${org}/${repo}/${email}`),
    );
    return { grant };
  });
  app.post<{ Body: Subject }>("/v1/grants/runtime", async (req) => {
    const { email, org, repo, runtime, access, event } = await subject(req);
    if (!repo || !runtime || !access) throw new InvalidPathError("missing runtime or access", "");
    const grant = await writes.grantRuntime(
      { email, org, repo, runtime, access },
      event("grant", `${org}/${repo}/${runtime}/${email}`),
    );
    return { grant };
  });
}
