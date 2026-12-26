import {
  credentialListSchema,
  credentialSchema,
  ForbiddenError,
  NotFoundError,
  parseContract,
} from "@dotlocker/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuditWrite } from "../audit.js";
import type { AuthMutations } from "../auth-mutations.js";
import type { AuthStore } from "../auth-store.js";
import { authorizedUntil, checkDeadline, isSessionToken } from "../authorization.js";
import { reviewedKeyRequest } from "../key-policy.js";

export function tokenRoutes(app: FastifyInstance, auth: AuthStore, writes: AuthMutations) {
  function event(req: FastifyRequest, id: string, status: number): AuditWrite {
    return {
      authorizedUntil: authorizedUntil(req.token!),
      org: req.token!.org,
      tokenId: req.token!.id,
      action: "token",
      path: id,
      status,
      ip: req.ip,
    };
  }
  // An app-scoped session may see and revoke its own sessions, never local
  // keys or another subject's sessions, including for organization admins.
  async function visible(req: FastifyRequest) {
    const token = req.token!;
    if (!isSessionToken(token)) throw new ForbiddenError();
    const admin = !token.authority && (await auth.isOrgAdmin(token.userEmail, token.org));
    const rows = await auth.listTokens(token.org);
    checkDeadline(authorizedUntil(token));
    return rows.filter(
      (row) =>
        row.org === token.org &&
        (row.userEmail === token.userEmail || admin) &&
        (!token.authority || (isSessionToken(row) && row.label === token.label)),
    );
  }

  app.get("/v1/tokens", async (req) => {
    const rows = await visible(req);
    return parseContract(credentialListSchema, {
      tokens: rows.filter((row) => !isSessionToken(row)),
      sessions: rows.filter(isSessionToken),
    });
  });

  app.post("/v1/tokens", async (req) => {
    const token = req.token!;
    const body = await reviewedKeyRequest(auth, token, req.body);
    checkDeadline(authorizedUntil(token));
    const minted = await writes.mintToken(
      {
        org: token.org,
        scopes: body.scopes,
        label: body.label ?? `api:${token.userEmail}`,
        expiresAt: body.expiresSeconds ? Date.now() + body.expiresSeconds * 1000 : null,
        userEmail: token.userEmail,
      },
      (id) => event(req, id, 200),
    );
    return { token: minted.plaintext, record: parseContract(credentialSchema, minted.record) };
  });

  app.patch<{ Params: { id: string } }>("/v1/tokens/:id", async (req, reply) => {
    const { id } = req.params;
    const target = (await visible(req)).find((row) => row.id === id);
    if (!target) throw new NotFoundError();
    if (
      isSessionToken(target) ||
      !target.userEmail ||
      target.service ||
      target.revokedAt !== null ||
      (target.expiresAt !== null && target.expiresAt <= Date.now())
    )
      return reply.code(400).send({ error: "PLUTO_TOKEN_NOT_EDITABLE" });
    const { scopes } = await reviewedKeyRequest(auth, req.token!, req.body, target.userEmail);
    checkDeadline(authorizedUntil(req.token!));
    const record = await writes.updateTokenScopes(id, target.org, scopes, event(req, id, 200));
    return { record: parseContract(credentialSchema, record) };
  });

  app.delete<{ Params: { id: string } }>("/v1/tokens/:id", async (req, reply) => {
    const { id } = req.params;
    if (!(await visible(req)).some((row) => row.id === id)) throw new NotFoundError();
    await writes.revokeToken(id, event(req, id, 204));
    return reply.code(204).send();
  });
}
