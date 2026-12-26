import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  buildServer,
  commitRuntimeVersion,
  createOrg,
  FileStore,
  getRuntimeHead,
  listRuntimeVersions,
  openDb,
  type DB,
} from "../src/index.js";
import { openServiceDb } from "../src/db/sqlite.js";
import { FilesystemObjectStore } from "../src/object-store.js";
import { exerciseObjects } from "./object-contract.js";

const scope = { org: "acme", repo: "portal", runtime: "preview" };
const prefix = "acme/portal/preview";
const input = {
  ...scope,
  files: [{ path: "file.txt", size: 3, sha256: createHash("sha256").update("one").digest("hex") }],
  expectedParentHash: null,
  createdBy: null,
};
let root: string;
let path: string;
let db: DB;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dotlocker-storage-"));
  path = join(root, "store.db");
  db = openDb(path);
  createOrg(db, scope.org);
});
afterEach(() => {
  if (db?.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

// Exercise the last pre-upload schema, with existing history and a legacy unbound link.
function downgradeFixture() {
  const { version } = commitRuntimeVersion(db, input);
  db.exec(`
    DELETE FROM schema_version WHERE version > 3;
    DROP TABLE runtime_uploads;
    ALTER TABLE runtime_versions DROP COLUMN restored_from;
    ALTER TABLE public_files DROP COLUMN sha256;
    INSERT INTO public_files(id, path, org, created_at)
      VALUES ('legacy', 'acme/portal/preview/file.txt', 'acme', 1);
  `);
  db.close();
  return version;
}

it("refuses to upgrade on service startup, preserves old records during explicit upgrade and restarts", () => {
  const version = downgradeFixture();
  expect(() => openServiceDb(path)).toThrow(/schema/i);
  db = new Database(path);
  expect(db.prepare("SELECT max(version) FROM schema_version").pluck().get()).toBe(3);
  db.close();
  db = openDb(path);
  expect(db.prepare("SELECT sha256 FROM public_files WHERE id='legacy'").pluck().get()).toBeNull();
  db.close();
  db = openServiceDb(path);
  expect(getRuntimeHead(db, "acme", "portal", "preview")).toEqual(version);
  expect(db.pragma("foreign_key_check")).toEqual([]);
});

it("rolls back DDL, version markers and data on an interrupted upgrade before retry", () => {
  const original = downgradeFixture();
  db = new Database(path);
  db.exec(`CREATE TRIGGER stop_upgrade BEFORE INSERT ON schema_version WHEN NEW.version = 5
           BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`);
  db.close();
  expect(() => openDb(path)).toThrow(/fixture interruption/);
  db = new Database(path);
  expect(db.prepare("SELECT max(version) FROM schema_version").pluck().get()).toBe(3);
  expect(db.pragma("table_info(runtime_uploads)")).toEqual([]);
  expect(db.pragma("table_info(runtime_versions)")).not.toContainEqual(
    expect.objectContaining({ name: "restored_from" }),
  );
  expect(db.pragma("table_info(public_files)")).not.toContainEqual(
    expect.objectContaining({ name: "sha256" }),
  );
  expect(db.prepare("SELECT version_hash FROM runtime_heads").pluck().get()).toBe(original.hash);
  db.exec("DROP TRIGGER stop_upgrade");
  db.close();
  db = openDb(path);
  expect(db.prepare("SELECT max(version) FROM schema_version").pluck().get()).toBe(6);
  expect(getRuntimeHead(db, "acme", "portal", "preview")).toEqual(original);
});

it("does not downgrade an unknown version or accept a damaged current schema", () => {
  db.exec("INSERT INTO schema_version VALUES (7)");
  db.close();
  expect(() => openServiceDb(path)).toThrow(/schema/i);
  expect(() => openDb(path)).toThrow(/schema/i);
  db = new Database(path);
  db.exec("DELETE FROM schema_version WHERE version=7; DROP TABLE runtime_uploads");
  db.close();
  expect(() => openServiceDb(path)).toThrow(/schema/i);
});

it("recovers the prior head, draft and history after an interrupted head update", () => {
  const { version } = commitRuntimeVersion(db, input);
  db.exec(`CREATE TRIGGER stop_head BEFORE UPDATE ON runtime_heads
           BEGIN SELECT RAISE(ABORT, 'interrupted head'); END`);
  const change = { ...input, files: [], expectedParentHash: version.hash };
  expect(() => commitRuntimeVersion(db, change)).toThrow(/interrupted head/);
  db.close();
  db = openServiceDb(path);
  expect(listRuntimeVersions(db, "acme", "portal", "preview")).toEqual([version]);
  expect(db.prepare("SELECT sha256 FROM file_records WHERE deleted_at IS NULL").pluck().get()).toBe(
    input.files[0].sha256,
  );
  db.exec("DROP TRIGGER stop_head");
  expect(commitRuntimeVersion(db, change).version.parentHash).toBe(version.hash);
});

it("separates liveness from readiness and does not disclose backend details", async () => {
  const files = join(root, "files");
  const app = await buildServer({ db, store: new FileStore({ root: files }) });
  try {
    const ready = () => app.inject({ url: "/v1/ready" });
    expect((await ready()).json()).toEqual({ ok: true });
    rmSync(files, { recursive: true });
    const failed = await ready();
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ ok: false });
    expect((await app.inject({ url: "/v1/health" })).statusCode).toBe(200);
    mkdirSync(files);
    expect((await ready()).statusCode).toBe(200);
    db.exec("DROP TABLE runtime_uploads");
    expect((await ready()).statusCode).toBe(503);
  } finally {
    await app.close();
  }
});

it("satisfies the shared filesystem and S3 object contract", async () => {
  await exerciseObjects(
    new FilesystemObjectStore(new FileStore({ root: join(root, "objects"), maxBytes: 3 })),
  );
});

it("rejects oversized blobs and removes staging bytes when atomic replacement fails", () => {
  const files = join(root, "files");
  const store = new FileStore({ root: files, maxBytes: 3 });
  expect(() => store.writeBlob(Buffer.alloc(4))).toThrow(/exceeds/);
  mkdirSync(join(files, prefix, "folder"), { recursive: true });
  expect(() => store.write(`${prefix}/folder`, Buffer.from("one"))).toThrow();
  expect(readdirSync(join(files, prefix))).toEqual(["folder"]);
});

it("refuses symlinked storage parents and does not follow them on reads or listing", () => {
  const files = join(root, "files");
  const store = new FileStore({ root: files });
  mkdirSync(join(files, "acme", "portal"), { recursive: true });
  symlinkSync(root, join(files, prefix), "dir");
  expect(() => store.write(`${prefix}/outside`, Buffer.from("one"))).toThrow();
  expect(existsSync(join(root, "outside"))).toBe(false);
  expect(() => store.read(`${prefix}/store.db`)).toThrow();
  expect(() => store.list(prefix)).toThrow();
  expect(() => store.listOrg("acme")).toThrow();
  expect(() => store.listOrg("..")).toThrow();
});
