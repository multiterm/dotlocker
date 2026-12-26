import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { OperationsStore } from "../operations-store.js";
import { commitSchema, isValidOrgName, inventorySchema } from "@dotlocker/shared";
import {
  assertSafeName,
  canonicalFiles,
  ConflictError,
  ForbiddenError,
  InvalidPathError,
  isDigest,
  PlutoError,
  runtimePrefix,
  validatePayload,
  type RuntimeScope,
  type RuntimeVersion,
} from "@dotlocker/shared";
import type { RuntimePolicy } from "../runtime-policy.js";
import { readEvidence, type releasePolicy, type ReleaseEvidenceReader } from "../release-policy.js";
import type { MetadataStore } from "../metadata-store.js";
import type { ObjectStore } from "../object-store.js";
import type { AuthStore } from "../auth-store.js";
import {
  authorizedUntil,
  checkDeadline,
  parseAndAuthorize,
  requireRuntime,
} from "../authorization.js";
import { checkDraft, identicalTree } from "../runtime-versions.js";
import { project, verifiedBlob } from "../projection.js";

interface Dependencies {
  auth: AuthStore;
  policy: RuntimePolicy;
  metadata: MetadataStore;
  store: ObjectStore;
  operations: OperationsStore;
  releases: ReturnType<typeof releasePolicy>;
  releaseEvidence?: ReleaseEvidenceReader;
}

export function runtimeRoutes(
  app: FastifyInstance,
  { auth, metadata, store, policy, operations, releases, releaseEvidence }: Dependencies,
) {
  const base = "/v1/runtimes/:org/:repo/:runtime";
  // Empty published trees must remain discoverable for history and restore.
  app.get("/v1/runtimes/:org", async (req) => {
    const { org } = req.params as { org: string };
    if (org !== req.token!.org || !isValidOrgName(org)) throw new ForbiddenError();
    const scopes = new Map<string, RuntimeScope>();
    for (const row of [...(await metadata.heads(org)), ...(await metadata.listFiles(org))]) {
      scopes.set(runtimePrefix(row), { org, repo: row.repo, runtime: row.runtime });
    }
    const runtimes = [];
    for (const scope of scopes.values()) {
      try {
        await requireRuntime(auth, req.token!, scope, "read");
      } catch (error) {
        if (error instanceof ForbiddenError) continue;
        throw error;
      }
      runtimes.push({ ...scope, managed: policy.isManaged(scope) });
    }
    return inventorySchema.parse({ runtimes });
  });
  app.get(`${base}/write-policy`, async (req) => {
    const scope = req.params as RuntimeScope;
    await requireRuntime(auth, req.token!, scope, "write");
    return { managed: policy.isManaged(scope) };
  });
  app.put(`${base}/objects/:sha256`, async (req, reply) => {
    const { org, repo, runtime, sha256 } = req.params as RuntimeScope & { sha256: string };
    const scope = { org, repo, runtime };
    await requireRuntime(auth, req.token!, scope, "write");
    if (!isDigest(sha256)) return reply.code(400).send({ error: "PLUTO_INVALID_PATH" });
    if (!/^application\/octet-stream(?:;|$)/i.test(req.headers["content-type"] ?? ""))
      return reply.code(415).send({ error: "PLUTO_UNSUPPORTED_MEDIA_TYPE" });
    if (!Buffer.isBuffer(req.body)) return reply.code(400).send({ error: "PLUTO_INVALID_BODY" });
    if (createHash("sha256").update(req.body).digest("hex") !== sha256)
      return reply.code(409).send({ error: "PLUTO_OBJECT_HASH_MISMATCH" });
    const managed = policy.isManaged(scope);
    validatePayload(managed ? ".env" : null, req.body, managed);
    await store.writeBlob(req.body);
    const until = authorizedUntil(req.token!);
    checkDeadline(until);
    await metadata.stageUpload({
      ...scope,
      tokenId: req.token!.id,
      sha256,
      authorizedUntil: until,
    });
    return reply.code(204).send();
  });
  app.post(`${base}/versions`, async (req, reply) => {
    const { org, repo, runtime } = req.params as RuntimeScope;
    const scope = { org, repo, runtime };
    const prefix = runtimePrefix(scope);
    const token = req.token!;
    await requireRuntime(auth, token, scope, "write");
    const parsed = commitSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "PLUTO_INVALID_BODY" });
    const { expectedParentHash, source, restoredFrom } = parsed.data;
    const files = canonicalFiles(scope, parsed.data.files);
    const managed = policy.isManaged(scope);
    if (managed && (files.length !== 1 || files[0].path !== ".env"))
      throw new InvalidPathError("expected one managed file", "");
    for (const file of files) assertSafeName(file.path);
    try {
      const head = await metadata.head(org, repo, runtime);
      if ((head?.hash ?? null) !== expectedParentHash)
        throw new ConflictError("runtime head changed");
      const approvalExpiresAt = releases.authorize(scope, token, { ...parsed.data, files });
      if (source === "draft") {
        await requireRuntime(auth, token, scope, "read");
        const rows = await metadata.listFiles(org, repo, runtime);
        for (const row of rows) {
          const allowed = await parseAndAuthorize(auth, token, row.path, "read");
          if (allowed instanceof PlutoError) throw allowed;
        }
        // Report stale review without probing a no-longer-referenced object.
        // The adapter repeats the comparison inside the head transaction.
        checkDraft(
          { ...scope, files, source, expectedParentHash, createdBy: token.userEmail },
          rows.map(({ relPath: path, sha256, size }) => ({ path, sha256, size })),
        );
      }
      // A digest alone is never an object capability. Accept a scoped upload or
      // an authorized existing reference at this path, never a global blob lookup.
      let history: readonly RuntimeVersion[] | undefined;
      if (source === "restore" || restoredFrom) {
        await requireRuntime(auth, token, scope, "read");
        history = await metadata.versions(org, repo, runtime);
        const prior = history.find((v) => v.hash === restoredFrom);
        if (!prior || !identicalTree(files, prior))
          throw new ConflictError("restore manifest changed");
      }
      for (const path of new Set(
        [...files, ...(head?.files ?? [])].map((f) => `${prefix}/${f.path}`),
      )) {
        const permission = await parseAndAuthorize(auth, token, path, "write");
        if (permission instanceof PlutoError) throw permission;
      }
      for (const file of files) {
        const path = `${prefix}/${file.path}`;
        if (!(await metadata.hasUpload({ ...scope, tokenId: token.id, sha256: file.sha256 }))) {
          if ((await parseAndAuthorize(auth, token, path, "read")) instanceof PlutoError)
            throw new ForbiddenError();
          const draft = await metadata.getFile(path);
          if (!draft || draft.deletedAt !== null || draft.sha256 !== file.sha256) {
            history ??= await metadata.versions(org, repo, runtime);
            if (
              !history.some((v) =>
                v.files.some((f) => f.path === file.path && f.sha256 === file.sha256),
              )
            )
              throw new ForbiddenError();
          }
        }
        validatePayload(file.path, await verifiedBlob(store, file), managed);
      }
      const event = {
        org,
        tokenId: token.id,
        action: "version" as const,
        path: prefix,
        status: 201,
        ip: req.ip,
      };
      const result = await metadata.commitVersion(
        {
          ...scope,
          files,
          createdBy: token.userEmail,
          // Recheck every applicable deadline under the writer lock, after blob I/O.
          approvalExpiresAt: Math.min(approvalExpiresAt ?? Infinity, authorizedUntil(token)),
          expectedParentHash,
          source,
          restoredFrom,
        },
        metadata.transactionalAudit ? event : undefined,
      );
      const status = result.created ? 201 : 200;
      if (!metadata.transactionalAudit) await operations.record({ ...event, status });
      let projection: "ready" | "pending" = "ready";
      try {
        await project(store, metadata, result.version, authorizedUntil(token));
      } catch {
        projection = "pending";
      }
      return reply.code(status).send({ ...result, projection });
    } catch (e) {
      if (!(e instanceof ConflictError)) throw e;
      const currentHash = (await metadata.head(org, repo, runtime))?.hash ?? null;
      return reply.code(409).send({ error: e.code, expectedParentHash, currentHash });
    }
  });
  app.post(`${base}/projection`, async (req, reply) => {
    const scope = req.params as RuntimeScope;
    await requireRuntime(auth, req.token!, scope, "write");
    const head = await metadata.head(scope.org, scope.repo, scope.runtime);
    if (!head || head.hash !== (req.body as { hash?: string })?.hash)
      throw new ConflictError("head changed");
    await project(store, metadata, head, authorizedUntil(req.token!));
    return reply.send({ hash: head.hash, projection: "ready" });
  });
  for (const kind of ["head", "versions"] as const)
    app.get(`${base}/${kind}`, async (req) => {
      const scope = req.params as RuntimeScope;
      await requireRuntime(auth, req.token!, scope, "read");
      const versions =
        kind === "head"
          ? [await metadata.head(scope.org, scope.repo, scope.runtime)]
          : await metadata.versions(scope.org, scope.repo, scope.runtime);
      for (const path of new Set(versions.flatMap((v) => v?.files.map((f) => f.path) ?? []))) {
        const allowed = await parseAndAuthorize(
          auth,
          req.token!,
          `${runtimePrefix(scope)}/${path}`,
          "read",
        );
        if (allowed instanceof PlutoError) throw allowed;
      }
      if (kind === "head") return { version: versions[0] };
      const history = versions.filter((v): v is RuntimeVersion => v !== null);
      return {
        versions: history,
        protected: releases.protected(scope),
        evidence: await readEvidence(scope, history, releaseEvidence),
      };
    });
}
