import { z } from "zod";
import { canonicalFiles, isDigest, runtimePrefix, type RuntimeScope } from "./manifest.js";
import { isValidOrgName, isValidSegment, normalizePath } from "./path.js";
import { ConflictError } from "./errors.js";

// Transport contracts: no environment, Node builtins, database rows or payload values.
export const digestSchema = z.string().refine(isDigest);
export const runtimeScopeSchema = z.object({
  org: z.string().refine(isValidOrgName),
  repo: z.string().refine(isValidSegment),
  runtime: z.string().refine(isValidSegment),
});
const relativePath = z
  .string()
  .max(1024)
  .refine((path) => {
    try {
      normalizePath(`aa/r/t/${path}`);
      return true;
    } catch {
      return false;
    }
  });
const size = z
  .int()
  .min(0)
  .max(256 * 1024);
const timestamp = z.int().nonnegative();
export const manifestEntrySchema = z.strictObject({
  path: relativePath,
  sha256: digestSchema,
  size,
});
export const versionSchema = runtimeScopeSchema
  .extend({
    hash: digestSchema,
    shortHash: z.string().regex(/^[0-9a-f]{12}$/),
    treeHash: digestSchema,
    parentHash: digestSchema.nullable(),
    createdAt: timestamp,
    createdBy: z.string().nullable(),
    restoredFrom: digestSchema.nullable().optional(),
    files: z.array(manifestEntrySchema).max(1024),
  })
  .refine((v) => {
    if (v.shortHash !== v.hash.slice(0, 12)) return false;
    try {
      canonicalFiles(v, v.files);
      return true;
    } catch {
      return false;
    }
  });
export const commitSchema = z
  .strictObject({
    files: z.array(manifestEntrySchema).max(1024),
    expectedParentHash: digestSchema.nullable(),
    source: z.enum(["draft", "upload", "restore"]).optional(),
    restoredFrom: digestSchema.optional(),
  })
  .refine((c) => (c.source === "restore") === (c.restoredFrom !== undefined));
export const commitResultSchema = z.object({
  created: z.boolean(),
  version: versionSchema,
  projection: z.enum(["ready", "pending"]).optional(),
});
export const headSchema = z.object({ version: versionSchema.nullable() });
export const historySchema = z.object({ versions: z.array(versionSchema) });
export const fileRecordSchema = runtimeScopeSchema
  .extend({
    path: z.string(),
    relPath: relativePath,
    size,
    sha256: digestSchema,
    uploadedBy: z.string().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
    deletedAt: timestamp.nullable().optional(),
    publicUrl: z
      .string()
      .regex(/^\/public\/[0-9a-f]{32}$/)
      .nullable()
      .optional(),
    managed: z.boolean().optional(),
    shareable: z.boolean().optional(),
    versionHash: digestSchema.optional(),
  })
  .refine((f) => f.path === `${runtimePrefix(f)}/${f.relPath}` && f.path.length <= 1024);
export const fileListSchema = z.object({ files: z.array(fileRecordSchema) });
// Storage diagnostics are scoped metadata, not a list of deletable objects.
// Project only the fields used for the comparison, not backend configuration.
export const storageReportSchema = z
  .object({
    org: runtimeScopeSchema.shape.org,
    backend: z.enum(["filesystem", "garage"]),
    connected: z.literal(true),
    files: z.int().nonnegative(),
    bytes: z.int().nonnegative(),
    objects: z.int().nonnegative(),
    missing: z.array(z.string().max(1024)).max(100),
    orphaned: z.array(z.string().max(1024)).max(100),
    checkedAt: timestamp,
  })
  .refine((report) => {
    try {
      return [...report.missing, ...report.orphaned].every(
        (path) => normalizePath(path).org === report.org,
      );
    } catch {
      return false;
    }
  });
export const resolutionSchema = z.object({
  files: z.array(
    z.string().refine((path) => {
      try {
        normalizePath(path);
        return true;
      } catch {
        return false;
      }
    }),
  ),
});
export const inventorySchema = z.object({
  runtimes: z.array(runtimeScopeSchema.extend({ managed: z.boolean() })),
});
// Requests are operator review notices, not capability-bearing receipts.
export const runtimeAccessSchema = z.strictObject({
  ...runtimeScopeSchema.shape,
  read: z.literal("allowed"),
  write: z.enum(["allowed", "missing_resource_grant", "outside_authority"]),
});
export const requestHours = [1, 4, 24] as const;
export const accessRequestSchema = z.strictObject({ hours: z.literal(requestHours) });
export const accessNoticeSchema = z.strictObject({
  ...runtimeScopeSchema.shape,
  status: z.literal("requested"),
  access: z.literal("write"),
  granted: z.literal(false),
  until: z.int().positive(),
});
export type AccessRequest = z.infer<typeof accessRequestSchema>;
export const diffSchema = z.strictObject({
  added: z.array(relativePath),
  changed: z.array(relativePath),
  removed: z.array(relativePath),
  unchanged: z.array(relativePath),
});
export const errorSchema = z.object({
  error: z.string().regex(/^(?:PLUTO|DOTLOCKER)_[A-Z0-9_]{2,72}$/),
  expectedParentHash: digestSchema.nullable().optional(),
  currentHash: digestSchema.nullable().optional(),
});
const isoDate = z.iso.datetime();
export const activationReceiptSchema = z
  .strictObject({
    ...runtimeScopeSchema.shape,
    mode: z.enum(["pull", "sync", "stage"]),
    versions: z.record(z.string().refine(isValidSegment), digestSchema),
    updatedAt: isoDate,
    cloudGenerated: z.boolean(),
    pulledAt: isoDate.nullable(),
    syncedAt: isoDate.nullable(),
    stagedAt: isoDate.nullable(),
    fileCount: z.int().positive(),
    totalBytes: z.int().nonnegative(),
    files: z
      .array(z.strictObject({ path: relativePath, bytes: size, sha256: digestSchema }))
      .min(1)
      .max(1024),
  })
  .refine(
    (r) =>
      r.fileCount === r.files.length &&
      r.totalBytes === r.files.reduce((n, f) => n + f.bytes, 0) &&
      new Set(r.files.map((f) => f.path.toLowerCase())).size === r.fileCount &&
      r.cloudGenerated === (r.mode !== "stage") &&
      (r.mode === "stage"
        ? !Object.keys(r.versions).length
        : r.mode === "pull"
          ? Object.keys(r.versions).length === 1 && !!r.versions[r.runtime]
          : r.files.every((f) => !!r.versions[f.path.split("/")[0]])),
  );
export type FileMetadata = z.infer<typeof fileRecordSchema>;
export type CommitRequest = z.infer<typeof commitSchema>;
export type ActivationReceipt = z.infer<typeof activationReceiptSchema>;

/** Never surface schema diagnostics containing untrusted input to clients. */
export function parseContract<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ConflictError("invalid response contract");
  return result.data;
}
export function assertNamespace(scope: RuntimeScope, v: RuntimeScope) {
  if (runtimePrefix(scope) !== runtimePrefix(v))
    throw new ConflictError("unexpected runtime namespace");
}
