import { isValidOrgName } from "@dotlocker/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuthStore } from "../auth-store.js";
import { authorizedUntil, requireAdminSession } from "../authorization.js";
import type { OperationsStore } from "../operations-store.js";
import type { WebhookInput, WebhookPatch } from "../webhooks.js";

export function operationRoutes(
  app: FastifyInstance,
  auth: AuthStore,
  operations: OperationsStore,
) {
  async function actor(req: FastifyRequest) {
    const token = req.token!;
    await requireAdminSession(auth, token, token.org);
    return {
      org: token.org,
      tokenId: token.id,
      ip: req.ip,
      authorizedUntil: authorizedUntil(token),
    };
  }

  app.get<{ Params: { org: string }; Querystring: { limit?: string } }>(
    "/v1/audit/:org",
    async (req, reply) => {
      const { org } = req.params;
      if (!isValidOrgName(org)) return reply.code(400).send({ error: "PLUTO_INVALID_PATH" });
      await requireAdminSession(auth, req.token!, org);
      const raw = Number(req.query.limit ?? 100);
      const limit = Number.isFinite(raw) ? Math.max(1, Math.min(500, Math.trunc(raw))) : 100;
      return { audit: await operations.recent(org, limit) };
    },
  );

  const base = "/v1/webhooks";
  type Endpoint = { Params: { id: string } };
  app.get(base, async (req) => ({ webhooks: await operations.list((await actor(req)).org) }));
  app.post<{ Body: WebhookInput }>(base, async (req, reply) => {
    const admin = await actor(req);
    const body = req.body;
    if (!body?.name || !body.url || !Array.isArray(body.events))
      return reply.code(400).send({ error: "PLUTO_INVALID_BODY" });
    return reply.code(201).send(await operations.create(admin, body));
  });
  app.patch<Endpoint & { Body: WebhookPatch }>(`${base}/:id`, async (req, reply) => {
    const admin = await actor(req);
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body))
      return reply.code(400).send({ error: "PLUTO_INVALID_BODY" });
    return { webhook: await operations.update(admin, req.params.id, req.body) };
  });
  app.delete<Endpoint>(`${base}/:id`, async (req, reply) => {
    await operations.remove(await actor(req), req.params.id);
    return reply.code(204).send();
  });
  app.get<Endpoint>(`${base}/:id/deliveries`, async (req) => ({
    deliveries: await operations.deliveries((await actor(req)).org, req.params.id),
  }));
  app.post<{ Params: { id: string; delivery: string } }>(
    `${base}/:id/deliveries/:delivery/replay`,
    async (req, reply) => {
      await operations.replay(await actor(req), req.params.id, req.params.delivery);
      return reply.code(202).send({ status: "pending" });
    },
  );
}
