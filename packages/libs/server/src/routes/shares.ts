import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  PlutoError,
  shareableName,
  validatePayload,
} from "@dotlocker/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuthStore } from "../auth-store.js";
import type { AuditWrite } from "../audit.js";
import { authorizedUntil, checkDeadline, parseAndAuthorize } from "../authorization.js";
import type { FileRecord } from "../file-records.js";
import type { MetadataStore } from "../metadata-store.js";
import type { ObjectStore } from "../object-store.js";
import type { RuntimePolicy } from "../runtime-policy.js";
import type { ShareStore } from "../shares.js";
import { verifiedBlob } from "../projection.js";

interface Dependencies {
  auth: AuthStore;
  metadata: MetadataStore;
  store: ObjectStore;
  policy: RuntimePolicy;
  shares: ShareStore;
  contentType: (path: string) => string;
  event: (
    req: FastifyRequest,
    action: "put" | "delete",
    path: string,
    status: number,
  ) => AuditWrite;
}
export function shareRoutes(
  app: FastifyInstance,
  { auth, metadata, store, policy, shares, contentType, event }: Dependencies,
) {
  async function eligible(file: FileRecord) {
    return (
      file.deletedAt === null &&
      shareableName(file.path) &&
      !policy.isManaged(file) &&
      !(await metadata.hasHead(file.org, file.repo, file.runtime))
    );
  }
  async function asset(file: FileRecord) {
    if (!(await eligible(file))) throw new ForbiddenError();
    const body = await verifiedBlob(store, file);
    validatePayload(file.path, body);
    if (body.includes("encrypted:") || /(?:DOTENV|ENVX)_PUBLIC_KEY/.test(body.toString("utf8")))
      throw new ForbiddenError();
    return body;
  }
  app.get("/public/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!/^[a-f0-9]{32}$/.test(id)) throw new NotFoundError();
    const share = await shares.byId(id);
    if (!share?.sha256) throw new NotFoundError();
    const file = await metadata.getFile(share.path);
    if (!file || file.sha256 !== share.sha256) throw new NotFoundError();
    try {
      const body = await asset(file);
      if ((await shares.byId(id))?.sha256 !== file.sha256) throw new NotFoundError();
      return reply
        .header("Content-Type", contentType(file.path))
        .header("Cache-Control", "public, no-store")
        .header("Content-Security-Policy", "sandbox; default-src 'none'")
        .send(body);
    } catch (error) {
      if (error instanceof PlutoError) throw new NotFoundError();
      throw error;
    }
  });
  for (const method of ["POST", "DELETE"] as const)
    app.route({
      method,
      url: "/v1/public-files",
      handler: async (req, reply) => {
        const token = req.token!;
        const path = (req.body as { path?: string } | null)?.path;
        if (typeof path !== "string") return reply.code(400).send({ error: "PLUTO_INVALID_PATH" });
        const parsed = await parseAndAuthorize(auth, token, path, "write");
        if (parsed instanceof PlutoError) throw parsed;
        if (method === "DELETE") {
          await shares.revoke(path, event(req, "delete", `public/${path}`, 204));
          return reply.code(204).send();
        }
        const read = await parseAndAuthorize(auth, token, path, "read");
        if (read instanceof PlutoError) throw read;
        if (!shareableName(path) || policy.managedPath(path)) throw new ForbiddenError();
        const file = await metadata.getFile(path);
        if (!file || file.deletedAt !== null) throw new NotFoundError();
        const reviewed = (req.body as { sha256?: unknown }).sha256;
        if (reviewed !== undefined && reviewed !== file.sha256)
          throw new ConflictError("asset changed");
        await asset(file);
        const until = authorizedUntil(token);
        checkDeadline(until);
        const id = await shares.publish(
          file,
          token.userEmail,
          event(req, "put", `public/${path}`, 201),
          until,
        );
        return reply.code(201).send({ id, path, url: `/public/${id}` });
      },
    });
  return async (file: FileRecord) => {
    if (!(await eligible(file))) return { shareable: false, publicUrl: null };
    const row = await shares.byPath(file.path);
    return { shareable: true, publicUrl: row?.sha256 === file.sha256 ? `/public/${row.id}` : null };
  };
}
