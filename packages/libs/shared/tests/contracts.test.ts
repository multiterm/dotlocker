import { describe, expect, it } from "vitest";
import {
  activationReceiptSchema,
  commitSchema,
  credentialListSchema,
  diffManifests,
  diffSchema,
  errorSchema,
  fileRecordSchema,
  parseContract,
  resolveVersion,
  storageReportSchema,
  versionSchema,
} from "../src/index.js";

const scope = { org: "acme", repo: "portal", runtime: "dev" };
const hash = "a".repeat(64);
const file = { path: ".env", size: 10, sha256: hash };
const version = {
  ...scope,
  hash,
  shortHash: hash.slice(0, 12),
  treeHash: hash,
  parentHash: null,
  createdAt: 1,
  createdBy: null,
  files: [file],
};

describe("browser-safe wire contracts", () => {
  it("validates namespace, path and tree invariants", () => {
    expect(versionSchema.parse(version)).toEqual(version);
    for (const change of [
      { org: "_" },
      { repo: "../a" },
      { shortHash: "b".repeat(12) },
      { files: [file, file] },
      { files: [{ ...file, size: -1 }] },
      { files: [{ ...file, path: "a/../b" }] },
    ])
      expect(versionSchema.safeParse({ ...version, ...change }).success).toBe(false);
    const metadata = {
      ...scope,
      ...file,
      path: "acme/portal/dev/.env",
      relPath: file.path,
      updatedAt: 1,
      createdAt: 1,
      uploadedBy: null,
    };
    expect(fileRecordSchema.safeParse(metadata).success).toBe(true);
    expect(fileRecordSchema.safeParse({ ...metadata, runtime: "prod" }).success).toBe(false);
  });
  it("accepts only bounded, same-organization projection paths and discards backend configuration", () => {
    const report = {
      org: "acme",
      backend: "garage",
      connected: true,
      files: 1,
      bytes: 10,
      objects: 0,
      missing: ["acme/portal/dev/.env"],
      orphaned: [],
      checkedAt: 1,
    };
    expect(storageReportSchema.parse({ ...report, bucket: "internal" })).toEqual(report);
    for (const invalid of [
      { missing: ["other/portal/dev/.env"] },
      { orphaned: ["acme/app/../.env"] },
      { missing: Array(101).fill("acme/app/dev/.env") },
      { bytes: -1 },
    ])
      expect(storageReportSchema.safeParse({ ...report, ...invalid }).success).toBe(false);
  });
  it("keeps credential metadata in one organization with distinct key and session IDs", () => {
    const key = {
      id: "local_key-01",
      org: "acme",
      label: "test",
      userEmail: "user@example.invalid",
      service: null,
      scopes: [{ path: "acme/app/**", access: "read" }],
      createdAt: 1,
      expiresAt: null,
      revokedAt: null,
    };
    const session = {
      ...key,
      id: "session-id01",
      scopes: [{ path: "acme/_session", access: "read" }],
    };
    const valid = { tokens: [key], sessions: [session] };
    expect(
      parseContract(credentialListSchema, {
        tokens: [{ ...key, internal: true, scopes: [{ ...key.scopes[0], internal: true }] }],
        sessions: [session],
        internal: true,
      }),
    ).toEqual(valid);
    for (const change of [
      { tokens: [session], sessions: [] },
      { sessions: [key], tokens: [] },
      { sessions: [{ ...session, id: key.id }] },
      { sessions: [{ ...session, service: "worker" }] },
      { sessions: [{ ...session, userEmail: null }] },
      { tokens: [{ ...key, id: "../other" }] },
      { tokens: [{ ...key, scopes: [] }] },
      { tokens: [{ ...key, scopes: [{ path: "other/**", access: "read" }] }] },
      { tokens: [{ ...key, org: "other", scopes: [{ path: "other/**", access: "read" }] }] },
    ])
      expect(() => parseContract(credentialListSchema, { ...valid, ...change })).toThrow(
        /^invalid response contract$/,
      );
  });
  it("requires an explicit parent and binds restores to a version", () => {
    const request = { files: [file], expectedParentHash: null };
    expect(commitSchema.parse(request)).toEqual(request);
    expect(commitSchema.safeParse({ files: [file] }).success).toBe(false);
    expect(commitSchema.safeParse({ ...request, source: "restore" }).success).toBe(false);
    expect(
      commitSchema.safeParse({ ...request, source: "draft", restoredFrom: hash }).success,
    ).toBe(false);
    expect(
      commitSchema.safeParse({ ...request, source: "restore", restoredFrom: hash }).success,
    ).toBe(true);
  });
  it("compares metadata only and fails closed on ambiguous references", () => {
    const later = { ...version, hash: hash.slice(0, 63) + "b" };
    expect(() => resolveVersion([version, later], "aaaa")).toThrow(/ambiguous/);
    expect(() => resolveVersion([version], "bbbb")).toThrow(/unknown/);
    expect(resolveVersion([version, later], later.hash)).toBe(later);
    const diff = diffManifests(
      [file, { ...file, path: "old" }],
      [
        { ...file, size: 20 },
        { ...file, path: "new" },
      ],
    );
    expect(diffSchema.parse(diff)).toEqual({
      added: ["new"],
      changed: [".env"],
      removed: ["old"],
      unchanged: [],
    });
  });
  it("does not propagate arbitrary error details", () => {
    expect(parseContract(errorSchema, { error: "PLUTO_FORBIDDEN", message: "fixture" })).toEqual({
      error: "PLUTO_FORBIDDEN",
    });
    expect(() => parseContract(errorSchema, { error: "fixture" })).toThrow(
      /^invalid response contract$/,
    );
  });
  it("rejects credentials, cross-runtime pulls and inconsistent receipt counts", () => {
    const updatedAt = new Date(0).toISOString();
    const receipt = {
      ...scope,
      mode: "pull",
      cloudGenerated: true,
      versions: { dev: hash },
      updatedAt,
      pulledAt: updatedAt,
      syncedAt: null,
      stagedAt: null,
      fileCount: 1,
      totalBytes: 10,
      files: [{ path: file.path, bytes: 10, sha256: hash }],
    };
    expect(activationReceiptSchema.parse(receipt)).toEqual(receipt);
    for (const change of [
      { token: "fixture" },
      { runtime: "prod" },
      { fileCount: 2 },
      { totalBytes: 1 },
    ])
      expect(activationReceiptSchema.safeParse({ ...receipt, ...change }).success).toBe(false);
  });
});
