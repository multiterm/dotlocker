import { parseContract, storageReportSchema } from "@dotlocker/shared";
import type { FastifyInstance } from "fastify";
import { authorizedUntil, checkDeadline, requireAdminSession } from "../authorization.js";
import type { AuthStore } from "../auth-store.js";
import type { MetadataStore } from "../metadata-store.js";
import { S3ObjectStore, type ObjectStore } from "../object-store.js";
import { listRevision } from "../revisions.js";

export function storageRoutes(
  app: FastifyInstance,
  auth: AuthStore,
  metadata: MetadataStore,
  store: ObjectStore,
) {
  app.get("/v1/operations/storage", async (req) => {
    const token = req.token!;
    const { org } = token;
    await requireAdminSession(auth, token, org);
    // The path cache mirrors the committed head, or the unversioned view if
    // no head exists. Draft edits on a committed runtime are not drift.
    const files = await listRevision(metadata, org, undefined, undefined, {
      view: undefined,
      version: undefined,
    });
    checkDeadline(authorizedUntil(token));
    const objects = await store.listOrg(org);
    const metadataPaths = new Set(files.map((file) => file.path));
    const objectPaths = new Set(objects);
    const s3 = store instanceof S3ObjectStore;
    const report = parseContract(storageReportSchema, {
      org,
      connected: true,
      backend: s3 ? "garage" : "filesystem",
      files: files.length,
      bytes: files.reduce((total, file) => total + file.size, 0),
      objects: objects.length,
      missing: files
        .filter((file) => !objectPaths.has(file.path))
        .slice(0, 100)
        .map((file) => file.path),
      orphaned: objects.filter((path) => !metadataPaths.has(path)).slice(0, 100),
      checkedAt: Date.now(),
    });
    // Preserve the legacy admin REST field. Browser diagnostics discard it.
    return { ...report, bucket: s3 ? (process.env.DOTLOCKER_S3_BUCKET ?? null) : null };
  });
}
