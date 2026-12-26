// #region -- Content-addressed runtime versions -----------

import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import {
  canonicalFiles,
  ConflictError,
  ForbiddenError,
  InvalidPathError,
  isDigest,
  treePreimage,
  versionPreimage,
  type RuntimeScope,
  type RuntimeVersion,
  type RuntimeVersionFile,
} from "@dotlocker/shared";
export type { RuntimeVersion, RuntimeVersionFile } from "@dotlocker/shared";

export const SHORT_VERSION_LENGTH = 12;

export interface CommitInput extends RuntimeScope {
  readonly files: readonly RuntimeVersionFile[];
  readonly createdBy: string | null;
  readonly expectedParentHash: string | null;
  readonly source?: "draft" | "restore" | "upload";
  readonly restoredFrom?: string;
  /** Derived by the server. Never an input to the REST contract. */
  readonly approvalExpiresAt?: number;
}

export function checkDraft(input: CommitInput, draft: readonly RuntimeVersionFile[]) {
  if (input.source !== "draft") return;
  const canonical = canonicalFiles(input, draft);
  if (treePreimage(canonical) !== treePreimage(canonicalFiles(input, input.files)))
    throw new ConflictError("draft changed since review");
}

// An upload or a restore may replace a clean projection, but must not silently
// discard edits made by someone else. A legacy client can still publish an
// exact draft. Compare under the same lock as the parent, including first write.
export function guardDraft(
  input: CommitInput,
  draft: readonly RuntimeVersionFile[],
  head: RuntimeVersion | null,
) {
  if (input.source === "draft") return checkDraft(input, draft);
  if (head ? identicalTree(draft, head) : !draft.length) return;
  checkDraft({ ...input, source: "draft" }, draft);
}

export function prepareCommit(input: CommitInput) {
  if (input.expectedParentHash !== null && !isDigest(input.expectedParentHash))
    throw new InvalidPathError("explicit expected parent required", "");
  if (
    (input.source === "restore") !== (input.restoredFrom !== undefined) ||
    (input.restoredFrom !== undefined && !isDigest(input.restoredFrom))
  )
    throw new InvalidPathError("restore requires a valid source version", "");
  const files = canonicalFiles(input, input.files);
  const treeHash = hash(treePreimage(files));
  const versionHash = hash(versionPreimage(input, treeHash, input.expectedParentHash));
  return { files, treeHash, versionHash };
}

export function checkHead(input: CommitInput, current: string | null) {
  if (input.expectedParentHash !== current) throw new ConflictError("runtime head changed");
  checkApprovalDeadline(input);
}

export function checkApprovalDeadline(input: CommitInput) {
  if (input.approvalExpiresAt !== undefined && !(input.approvalExpiresAt > Date.now()))
    throw new ForbiddenError();
}

// A legacy tree used locale-dependent ordering. An identical manifest must not
// append a new version solely because the canonical sort changed.
export function identicalTree(files: readonly RuntimeVersionFile[], head: RuntimeVersion) {
  const prior = new Map(head.files.map((f) => [f.path, f]));
  return (
    files.length === prior.size &&
    files.every((f) => {
      const match = prior.get(f.path);
      return match?.sha256 === f.sha256 && match.size === f.size;
    })
  );
}

export interface CommitRuntimeVersionResult {
  readonly created: boolean;
  readonly version: RuntimeVersion;
}

export function commitRuntimeVersion(db: DB, input: CommitInput): CommitRuntimeVersionResult {
  const { files, treeHash, versionHash } = prepareCommit(input);

  const commit = db.transaction((): CommitRuntimeVersionResult => {
    const head = headRow(db, input.org, input.repo, input.runtime);

    if (input.restoredFrom) {
      const source = getRuntimeVersion(db, input, input.restoredFrom);
      if (!source || !identicalTree(files, source))
        throw new ConflictError("invalid restore source");
    }
    const currentHash = head?.hash ?? null;
    checkHead(input, currentHash);
    const draft = db
      .prepare(
        `SELECT rel_path AS path,sha256,size FROM file_records
      WHERE org=? AND repo=? AND runtime=? AND deleted_at IS NULL`,
      )
      .all(input.org, input.repo, input.runtime) as RuntimeVersionFile[];
    const prior = head ? rowToVersion(db, head) : null;
    guardDraft(input, draft, prior);
    if (prior && identicalTree(files, prior)) return { created: false, version: prior };

    const parentHash = currentHash;
    const createdAt = Math.max(Date.now(), (head?.created_at ?? 0) + 1);
    db.prepare(
      `INSERT INTO runtime_versions
       (hash, short_hash, tree_hash, parent_hash, org, repo, runtime, created_at, created_by, restored_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      versionHash,
      versionHash.slice(0, SHORT_VERSION_LENGTH),
      treeHash,
      parentHash,
      input.org,
      input.repo,
      input.runtime,
      createdAt,
      input.createdBy,
      input.restoredFrom ?? null,
    );
    const insertFile = db.prepare(
      `INSERT INTO runtime_version_files (version_hash, path, sha256, size)
       VALUES (?, ?, ?, ?)`,
    );
    db.prepare(
      `UPDATE file_records SET deleted_at=?,updated_at=? WHERE org=? AND repo=? AND runtime=? AND deleted_at IS NULL`,
    ).run(createdAt, createdAt, input.org, input.repo, input.runtime);
    const updateDraft = db.prepare(`INSERT INTO file_records
      (path,org,repo,runtime,rel_path,size,sha256,uploaded_by,created_at,updated_at,deleted_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,NULL) ON CONFLICT(path) DO UPDATE SET
      size=excluded.size,sha256=excluded.sha256,uploaded_by=excluded.uploaded_by,updated_at=excluded.updated_at,deleted_at=NULL`);
    for (const file of files) {
      insertFile.run(versionHash, file.path, file.sha256, file.size);
      updateDraft.run(
        `${input.org}/${input.repo}/${input.runtime}/${file.path}`,
        input.org,
        input.repo,
        input.runtime,
        file.path,
        file.size,
        file.sha256,
        input.createdBy,
        createdAt,
        createdAt,
      );
    }
    db.prepare(
      `DELETE FROM public_files WHERE path IN (SELECT path FROM file_records WHERE org=? AND repo=? AND runtime=?)`,
    ).run(input.org, input.repo, input.runtime);
    db.prepare(
      `INSERT INTO runtime_heads (org, repo, runtime, version_hash)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(org, repo, runtime) DO UPDATE SET version_hash = excluded.version_hash`,
    ).run(input.org, input.repo, input.runtime, versionHash);

    checkHead(input, currentHash);
    return {
      created: true,
      version: {
        hash: versionHash,
        shortHash: versionHash.slice(0, SHORT_VERSION_LENGTH),
        treeHash,
        parentHash,
        org: input.org,
        repo: input.repo,
        runtime: input.runtime,
        createdAt,
        createdBy: input.createdBy,
        restoredFrom: input.restoredFrom ?? null,
        files,
      },
    };
  });
  // Reserve the writer before reading even when no head row exists.
  return commit.immediate();
}

// The original FK only references the hash. A missing or foreign version is
// corruption, not an empty head or permission to fall back to a mutable path.
function headRow(db: DB, org: string, repo: string, runtime: string) {
  const row = db
    .prepare(
      `SELECT v.* FROM runtime_heads h LEFT JOIN runtime_versions v
    ON v.hash=h.version_hash AND v.org=h.org AND v.repo=h.repo AND v.runtime=h.runtime
    WHERE h.org=? AND h.repo=? AND h.runtime=?`,
    )
    .get(org, repo, runtime) as VersionRow | undefined;
  if (row && !row.hash) throw new ConflictError("invalid runtime head binding");
  return row;
}

export function getRuntimeHead(
  db: DB,
  org: string,
  repo: string,
  runtime: string,
): RuntimeVersion | null {
  const row = headRow(db, org, repo, runtime);
  return row ? rowToVersion(db, row) : null;
}

export function getRuntimeVersion(db: DB, { org, repo, runtime }: RuntimeScope, hash: string) {
  const row = db
    .prepare(`SELECT * FROM runtime_versions WHERE org=? AND repo=? AND runtime=? AND hash=?`)
    .get(org, repo, runtime, hash) as VersionRow | undefined;
  return row ? rowToVersion(db, row) : null;
}

export function getRuntimeHeadFile(
  db: DB,
  org: string,
  repo: string,
  runtime: string,
  path: string,
): RuntimeVersionFile | null {
  const row = headRow(db, org, repo, runtime);
  if (!row) return null;
  return (
    (db
      .prepare("SELECT path,sha256,size FROM runtime_version_files WHERE version_hash=? AND path=?")
      .get(row.hash, path) as RuntimeVersionFile | undefined) ?? null
  );
}

export function listCommittedStoragePaths(
  db: DB,
  org: string,
  repo: string,
  runtime?: string,
): readonly string[] {
  const runtimeClause = runtime ? " AND h.runtime = ?" : "";
  const args = runtime ? [org, repo, runtime] : [org, repo];
  const rows = db
    .prepare(
      `SELECT h.runtime, v.hash, f.path FROM runtime_heads h
       LEFT JOIN runtime_versions v ON v.hash=h.version_hash AND v.org=h.org AND v.repo=h.repo AND v.runtime=h.runtime
       LEFT JOIN runtime_version_files f ON f.version_hash=v.hash
       WHERE h.org = ? AND h.repo = ?${runtimeClause}
       ORDER BY h.runtime, f.path`,
    )
    .all(...args) as Array<{ runtime: string; hash: string | null; path: string | null }>;
  return rows.flatMap((row) => {
    if (!row.hash) throw new ConflictError("invalid runtime head binding");
    return row.path === null ? [] : [`${org}/${repo}/${row.runtime}/${row.path}`];
  });
}

export function hasRuntimeHead(db: DB, org: string, repo: string, runtime: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM runtime_heads WHERE org = ? AND repo = ? AND runtime = ?")
      .get(org, repo, runtime),
  );
}

export function listRuntimeVersions(
  db: DB,
  org: string,
  repo: string,
  runtime: string,
): readonly RuntimeVersion[] {
  const rows = db
    .prepare(
      `SELECT * FROM runtime_versions
       WHERE org = ? AND repo = ? AND runtime = ?
       ORDER BY created_at DESC`,
    )
    .all(org, repo, runtime) as VersionRow[];
  return rows.map((row) => rowToVersion(db, row));
}

function rowToVersion(db: DB, row: VersionRow): RuntimeVersion {
  const files = db
    .prepare(
      "SELECT path, sha256, size FROM runtime_version_files WHERE version_hash = ? ORDER BY path",
    )
    .all(row.hash) as RuntimeVersionFile[];
  return {
    hash: row.hash,
    shortHash: row.short_hash,
    treeHash: row.tree_hash,
    parentHash: row.parent_hash,
    org: row.org,
    repo: row.repo,
    runtime: row.runtime,
    createdAt: row.created_at,
    createdBy: row.created_by,
    restoredFrom: row.restored_from,
    files,
  };
}

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

interface VersionRow {
  readonly hash: string;
  readonly short_hash: string;
  readonly tree_hash: string;
  readonly parent_hash: string | null;
  readonly org: string;
  readonly repo: string;
  readonly runtime: string;
  readonly created_at: number;
  readonly created_by: string | null;
  readonly restored_from: string | null;
}

// #endregion ------------------------------------------------
