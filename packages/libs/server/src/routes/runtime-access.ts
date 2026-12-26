import {
  accessNoticeSchema,
  accessRequestSchema,
  ConflictError,
  ForbiddenError,
  InvalidPathError,
  NotFoundError,
  runtimeAccessSchema,
  runtimePrefix,
  type RuntimeScope,
} from "@dotlocker/shared";
import type { FastifyInstance } from "fastify";
import type { AuthStore } from "../auth-store.js";
import {
  authorizedUntil,
  checkDeadline,
  isSessionToken,
  requireRuntime,
  type RequestToken,
} from "../authorization.js";
import type { MetadataStore } from "../metadata-store.js";
import type { OperationsStore } from "../operations-store.js";

/** A member can ask for a time-limited review only for an existing, readable
 * runtime. The audit stream is the review inbox; it never confers authority. */
export function runtimeAccessRoutes(
  app: FastifyInstance,
  auth: AuthStore,
  metadata: MetadataStore,
  operations: OperationsStore,
) {
  const url = "/v1/runtimes/:org/:repo/:runtime/access";
  async function explain(token: RequestToken, scope: RuntimeScope) {
    if (!token.authority || !token.userEmail || !isSessionToken(token)) throw new ForbiddenError();
    await requireRuntime(auth, token, scope, "read");
    const { org, repo, runtime } = scope;
    if (
      !(await metadata.hasHead(org, repo, runtime)) &&
      !(await metadata.listFiles(org, repo, runtime)).length
    )
      throw new NotFoundError();
    const prefix = runtimePrefix(scope);
    const allowed = await token.authority.permits(org, `${prefix}/**`, "write");
    const write = !allowed
      ? "outside_authority"
      : (await auth.authorizeGrant(token.userEmail, prefix, "write"))
        ? "allowed"
        : "missing_resource_grant";
    return runtimeAccessSchema.parse({ org, repo, runtime, read: "allowed", write });
  }

  app.get<{ Params: RuntimeScope }>(url, (req) => explain(req.token!, req.params));
  app.post<{ Params: RuntimeScope }>(`${url}-requests`, async (req, reply) => {
    const input = accessRequestSchema.safeParse(req.body);
    if (!input.success) throw new InvalidPathError("invalid review duration", "");
    const token = req.token!;
    const { org, repo, runtime, write } = await explain(token, req.params);
    if (write === "outside_authority") throw new ForbiddenError();
    if (write === "allowed") throw new ConflictError("already authorized");
    checkDeadline(authorizedUntil(token));
    const until = Date.now() + input.data.hours * 3600000;
    const notice = accessNoticeSchema.parse({
      org,
      repo,
      runtime,
      access: "write",
      status: "requested",
      granted: false,
      until,
    });
    await operations.record({
      authorizedUntil: authorizedUntil(token),
      action: "access_request",
      org,
      tokenId: token.id,
      ip: req.ip,
      status: 202,
      path: runtimePrefix(notice),
      warning: `Write requested until ${new Date(until).toISOString()}. No access granted.`,
    });
    return reply.code(202).send(notice);
  });
}
