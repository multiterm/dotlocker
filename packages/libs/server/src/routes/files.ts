import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ConflictError,
  fileListSchema,
  InvalidPathError,
  isDigest,
  isValidOrgName,
  isValidSegment,
  NotFoundError,
  parseContract,
  PlutoError,
  resolutionSchema,
  validatePayload,
  type Access,
} from "@dotlocker/shared";
import type { AuditAction, AuditWrite } from "../audit.js";
import type { AuthStore } from "../auth-store.js";
import { authorizedUntil, checkDeadline, parseAndAuthorize } from "../authorization.js";
import type { MetadataStore } from "../metadata-store.js";
import type { ObjectStore } from "../object-store.js";
import type { OperationsStore } from "../operations-store.js";
import { listRevision, readRevision, resolveRevision, revision } from "../revisions.js";
import type { RuntimePolicy } from "../runtime-policy.js";
import type { shareRoutes } from "./shares.js";

interface Dependencies {
  auth: AuthStore;
  metadata: MetadataStore;
  store: ObjectStore;
  policy: RuntimePolicy;
  shareInfo: ReturnType<typeof shareRoutes>;
  operations: OperationsStore;
  event(req: FastifyRequest, action: AuditAction, path: string, status: number): AuditWrite;
}

function wildcard(req: FastifyRequest) {
  return (req.params as { "*": string })["*"];
}

function draftGuard(req: FastifyRequest) {
  const selection = revision(req.query, false);
  if (selection.view === "published" || selection.version)
    throw new InvalidPathError("published snapshots are immutable", "");
  const match = req.headers["if-match"];
  const absent = req.headers["if-none-match"];
  if (absent !== undefined && (absent !== "*" || match !== undefined))
    throw new InvalidPathError("invalid draft precondition", "");
  const expectedDigest =
    match === undefined ? (absent ? null : undefined) : match.match(/^"([a-f0-9]{64})"$/)?.[1];
  if (match !== undefined && !isDigest(expectedDigest))
    throw new InvalidPathError("invalid draft digest", "");
  const until = authorizedUntil(req.token!);
  checkDeadline(until);
  return { uncommittedOnly: !!req.machine, expectedDigest, authorizedUntil: until };
}

export function fileRoutes(
  app: FastifyInstance,
  { auth, metadata, store, policy, shareInfo, operations, event }: Dependencies,
) {
  const audit = (...args: Parameters<typeof event>) => operations.record(event(...args));
  async function authorizeFile(req: FastifyRequest, access: Access) {
    const path = wildcard(req);
    const parsed = await parseAndAuthorize(auth, req.token!, path, access);
    if (parsed instanceof PlutoError) {
      await audit(req, "deny", path, parsed.status);
      throw parsed;
    }
    return parsed;
  }

  app.get("/v1/files-meta/*", async (req, reply) => {
    const token = req.token!;
    const parts = wildcard(req).split("/").filter(Boolean);
    const [org, repo, runtime] = parts;
    if (!org || org !== token.org || !isValidOrgName(org))
      return reply.code(403).send({ error: "PLUTO_FORBIDDEN" });
    if (parts.length > 3 || parts.some((p) => !isValidSegment(p)))
      return reply.code(400).send({ error: "PLUTO_INVALID_PATH" });
    const selected = revision(req.query, !!req.machine);
    const files = [];
    for (const record of await listRevision(metadata, org, repo, runtime, selected)) {
      if (
        record.org !== org ||
        (repo && record.repo !== repo) ||
        (runtime && record.runtime !== runtime) ||
        record.deletedAt != null
      )
        throw new ConflictError("unexpected file metadata");
      if ((await parseAndAuthorize(auth, token, record.path, "read")) instanceof PlutoError)
        continue;
      files.push({ ...record, ...(await shareInfo(record)), managed: policy.isManaged(record) });
    }
    // Do not serialize private adapter columns. Keep the same wire contract as
    // the browser and SDK even when using an injected metadata backend.
    return parseContract(fileListSchema, { files });
  });

  app.get("/v1/files/*", async (req, reply) => {
    const { joined } = await authorizeFile(req, "read");
    try {
      const buf = await readRevision(metadata, store, joined, revision(req.query, !!req.machine));
      checkDeadline(authorizedUntil(req.token!));
      await audit(req, "get", joined, 200);
      return reply.header("Content-Type", "application/octet-stream").send(buf);
    } catch (err) {
      if (err instanceof NotFoundError) await audit(req, "get", joined, 404);
      throw err;
    }
  });

  // Both edits must test the same resource policy before staging, repeat the
  // preconditions under the adapter lock, and leave a committed projection alone.
  for (const method of ["PUT", "DELETE"] as const) {
    app.route({
      method,
      url: "/v1/files/*",
      handler: async (req, reply) => {
        const { joined, segments } = await authorizeFile(req, "write");
        const [org, repo, runtime] = segments;
        const action = method === "PUT" ? "put" : "delete";
        if (method === "PUT") {
          if (!/^application\/octet-stream(?:;|$)/i.test(req.headers["content-type"] ?? ""))
            return reply.code(415).send({ error: "PLUTO_UNSUPPORTED_MEDIA_TYPE" });
          if (!Buffer.isBuffer(req.body))
            return reply.code(400).send({ error: "PLUTO_INVALID_BODY" });
        }
        if (req.machine && (await metadata.hasHead(org, repo, runtime)))
          return reply
            .code(409)
            .send({ error: "DOTLOCKER_COMMITTED_RUNTIME_REQUIRES_RELEASE_WORKFLOW" });

        const atomic = metadata.transactionalAudit && segments.length >= 4;
        const body = method === "PUT" ? (req.body as Buffer) : undefined;
        const guard = draftGuard(req);
        const edit = { ...guard, audit: atomic ? event(req, action, joined, 204) : undefined };
        if (body) {
          try {
            const managed = policy.managedPath(joined);
            validatePayload(managed ? segments.slice(3).join("/") : joined, body, managed);
            checkDeadline(guard.authorizedUntil);
            await store.writeBlob(body);
            checkDeadline(guard.authorizedUntil);
            await metadata.upsertFile(joined, body, req.token!.userEmail, edit);
          } catch (err) {
            if (err instanceof PlutoError) await audit(req, action, joined, err.status);
            throw err;
          }
        } else await metadata.markDeleted(joined, edit);

        // The audit and metadata may already be committed. A subsequent cache
        // failure must not emit a second, contradictory mutation event.
        if (segments.length < 4 || !(await metadata.hasHead(org, repo, runtime))) {
          checkDeadline(guard.authorizedUntil);
          if (body) await store.write(joined, body);
          else {
            try {
              await store.delete(joined);
            } catch (err) {
              if (!(err instanceof NotFoundError)) throw err;
            }
          }
        }
        if (!atomic) await audit(req, action, joined, 204);
        return reply.code(204).send();
      },
    });
  }

  app.get("/v1/resolve/*", async (req, reply) => {
    const token = req.token!;
    const rawPath = wildcard(req);
    const parts = rawPath.split("/").filter(Boolean);
    const [org, ...prefixParts] = parts;
    if (parts.length < 2 || !isValidOrgName(org) || prefixParts.some((p) => !isValidSegment(p)))
      return reply.code(400).send({ error: "PLUTO_INVALID_PATH" });
    if (org !== token.org) {
      await audit(req, "deny", rawPath, 403);
      return reply.code(403).send({ error: "PLUTO_FORBIDDEN" });
    }
    const paths = await resolveRevision(metadata, store, parts, revision(req.query, !!req.machine));
    const files = [];
    for (const path of paths)
      if (!((await parseAndAuthorize(auth, token, path, "read")) instanceof PlutoError))
        files.push(path);
    const result = parseContract(resolutionSchema, { files });
    await audit(req, "resolve", rawPath, 200);
    return result;
  });
}
