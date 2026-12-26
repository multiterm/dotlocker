import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  commitRuntimeVersion,
  createOrg,
  FileStore,
  FilesystemObjectStore,
  openDb,
  openServiceDb,
  retentionPreview,
  S3ObjectStore,
  upsertFileRecord,
  type DB,
} from "../src/index.js";

const scope = { org: "acme", repo: "app", runtime: "preview" };
const day = 86_400_000;
let db: DB;
let root: string;
let path: string;
let files: FileStore;
let store: FilesystemObjectStore;
let now: number;
function location(hash: string) {
  return join(root, "files", ".pluto-objects", hash.slice(0, 2), hash.slice(2));
}
function blob(name: string, age = 30) {
  const hash = files.writeBlob(Buffer.from(name));
  const modified = new Date(now - age * day);
  utimesSync(location(hash), modified, modified);
  return hash;
}
function staged(hash: string, age: number, org = scope.org) {
  db.prepare(
    `INSERT INTO runtime_uploads (org,repo,runtime,token_id,sha256,expires_at) VALUES (?,?,?,?,?,?)`,
  ).run(org, scope.repo, scope.runtime, "private-fixture-id", hash, now - day * age);
}
function preview(graceDays = 7) {
  return retentionPreview({ db }, store, { now, graceDays });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dotlocker-retention-"));
  path = join(root, "metadata.db");
  db = openDb(path);
  createOrg(db, scope.org);
  createOrg(db, "other");
  files = new FileStore({ root: join(root, "files") });
  store = new FilesystemObjectStore(files);
  now = Date.now();
});
afterEach(() => {
  vi.restoreAllMocks();
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

it("protects every head, retained deployment/rollback manifest and live reference across namespaces after restart", async () => {
  const hashes = ["a", "b", "c"].map((name) => blob(name));
  const publish = (index: number, expectedParentHash: string | null, restoredFrom?: string) =>
    commitRuntimeVersion(db, {
      ...scope,
      expectedParentHash,
      createdBy: null,
      files: [{ path: "data", sha256: hashes[index], size: 1 }],
      ...(restoredFrom && { source: "restore" as const, restoredFrom }),
    }).version;
  const rollback = publish(0, null);
  const deployment = publish(1, rollback.hash);
  const restored = publish(0, deployment.hash, rollback.hash);
  publish(2, restored.hash);
  for (const hash of hashes) staged(hash, 28, "other");
  const draft = blob("draft");
  staged(draft, 15);
  upsertFileRecord(db, "other/app/dev/data", Buffer.from("draft"), null);
  const shared = blob("link");
  db.prepare(
    `INSERT INTO public_files (id,path,org,created_at,sha256) VALUES ('fixture','other/app/dev/data','other',1,?)`,
  ).run(shared);
  staged(shared, 28);
  const active = blob("staging");
  staged(active, 20);
  staged(active, -1, "other");
  db.close();
  db = openServiceDb(path);
  db.pragma("query_only=ON");
  const read = vi.spyOn(files, "readBlob");
  const result = await preview();
  expect(result).toMatchObject({
    previewOnly: true,
    protected: { count: 6 },
    candidates: { count: 0, bytes: 0 },
    missingProtected: 0,
  });
  expect(read).not.toHaveBeenCalled();
  for (const value of [
    ...hashes,
    draft,
    shared,
    active,
    "private-fixture-id",
    scope.org,
    scope.repo,
  ])
    expect(JSON.stringify(result)).not.toContain(value);
  expect(await preview()).toEqual(result);
});

it("uses the latest expiry, deletion and object age; never treats untracked bytes as disposable", async () => {
  const expired = blob("old");
  staged(expired, 8);
  const recent = blob("just expired");
  staged(recent, 20);
  staged(recent, 5, "other");
  staged(blob("fresh", 2), 10);
  blob("untracked");
  blob("draft");
  upsertFileRecord(db, "acme/app/dev/file", Buffer.from("draft"), null);
  db.prepare("UPDATE file_records SET deleted_at=?").run(now - 9 * day);
  const result = await preview();
  expect(result).toMatchObject({
    graceDays: 7,
    candidates: { count: 2, bytes: 8 },
    grace: { count: 2 },
    untracked: { count: 1 },
    protected: { count: 0 },
  });
  expect((await preview(10)).candidates.count).toBe(0);
  expect(files.readBlob(expired)).toEqual(Buffer.from("old"));
  expect(db.prepare("SELECT COUNT(*) FROM runtime_uploads").pluck().get()).toBe(4);
});

it("withholds candidate advice for incomplete storage, malformed metadata and unsafe policies", async () => {
  staged(blob("one"), 21);
  upsertFileRecord(db, "acme/app/dev/missing", Buffer.from("unavailable"), null);
  expect(await preview()).toMatchObject({ missingProtected: 1, candidates: null });
  for (const days of [-1, 0, 1.5, 3651, NaN]) await expect(preview(days)).rejects.toThrow();
  db.exec("UPDATE file_records SET sha256='bad'");
  await expect(preview()).rejects.toThrow(/inventory/i);
});

it("refuses links or unexpected entries instead of scanning unrelated directories", async () => {
  blob("one");
  symlinkSync(root, join(root, "files", ".pluto-objects", ".worktrees"), "dir");
  await expect(preview()).rejects.toThrow(/inventory/i);
});

it("does not report successful S3 path checks from incomplete or inconsistent projection pages", async () => {
  const fake = new S3ObjectStore({
    endpoint: "https://objects.invalid",
    bucket: "fixture",
    region: "test",
    accessKeyId: "fixture",
    secretAccessKey: "fixture",
  });
  const first = {
    IsTruncated: true,
    NextContinuationToken: "next",
    Contents: [{ Key: "files/acme/app/dev/a" }],
  };
  const last = { IsTruncated: false, Contents: [{ Key: "files/acme/app/dev/b" }] };
  const pages: unknown[] = [];
  vi.spyOn(S3Client.prototype, "send").mockImplementation((async (
    command: ListObjectsV2Command,
  ) => {
    if (
      !(command instanceof ListObjectsV2Command) ||
      command.input.Prefix !== "files/acme/" ||
      !pages.length
    )
      throw new Error("unexpected operation");
    return pages.shift();
  }) as typeof S3Client.prototype.send);
  pages.push(first, last);
  expect(await fake.listOrg("acme")).toEqual(["acme/app/dev/a", "acme/app/dev/b"]);
  for (const broken of [
    { IsTruncated: true },
    first,
    { ...last, Contents: first.Contents },
    { ...last, Contents: [{ Key: "files/beta/app/dev/x" }] },
  ]) {
    pages.push(first, broken);
    await expect(fake.listOrg("acme")).rejects.toThrow(/inventory/i);
    expect(pages).toHaveLength(0);
  }
});

it("lists S3 blob metadata only and refuses a truncated page without a fresh cursor", async () => {
  const digest = createHash("sha256").update("a").digest("hex");
  staged(digest, 30);
  const object = {
    Key: `objects/${digest.slice(0, 2)}/${digest.slice(2)}`,
    Size: 1,
    LastModified: new Date(now - day * 15),
  };
  const calls: string[] = [];
  const fake = new S3ObjectStore({
    endpoint: "https://objects.invalid",
    bucket: "private-bucket",
    region: "test",
    accessKeyId: "fixture",
    secretAccessKey: "fixture",
  });
  let broken = false;
  vi.spyOn(S3Client.prototype, "send").mockImplementation((async (
    command: ListObjectsV2Command,
  ) => {
    if (!(command instanceof ListObjectsV2Command) || command.input.Prefix !== "objects/")
      throw new Error("unexpected storage operation");
    calls.push(command.input.ContinuationToken ?? "first");
    if (!command.input.ContinuationToken)
      return { IsTruncated: true, NextContinuationToken: "next", Contents: [object] };
    return broken ? { IsTruncated: true, NextContinuationToken: "next" } : { IsTruncated: false };
  }) as typeof S3Client.prototype.send);
  expect(await retentionPreview({ db }, fake, { now })).toMatchObject({
    candidates: { count: 1, bytes: 1 },
  });
  expect(calls).toEqual(["first", "next"]);
  broken = true;
  await expect(retentionPreview({ db }, fake, { now })).rejects.toThrow(/inventory/i);
});
