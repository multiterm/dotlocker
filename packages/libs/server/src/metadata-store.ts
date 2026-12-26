import postgres from "postgres";
import type { DB } from "./db.js";
import { checkDeadline } from "./authorization.js";
import { recordAudit, type AuditEntry } from "./audit.js";
import { appendPostgresAudit } from "./operations-store.js";
import {
  getFileRecord,
  listFileRecords,
  markFileDeleted,
  upsertFileRecord,
  type FileRecord,
} from "./file-records.js";
import {
  commitRuntimeVersion,
  guardDraft,
  checkApprovalDeadline,
  checkHead,
  identicalTree,
  prepareCommit,
  type CommitInput,
  getRuntimeHead,
  getRuntimeHeadFile,
  getRuntimeVersion,
  hasRuntimeHead,
  listCommittedStoragePaths,
  listRuntimeVersions,
  type CommitRuntimeVersionResult,
  type RuntimeVersion,
  type RuntimeVersionFile,
} from "./runtime-versions.js";
import { createHash } from "node:crypto";
import { ConflictError, runtimePrefix, type RuntimeScope } from "@dotlocker/shared";

export interface DraftGuard {
  readonly authorizedUntil?: number;
  readonly uncommittedOnly?: boolean;
  readonly expectedDigest?: string | null;
  readonly audit?: AuditEntry;
}
function checkEdit(guard: DraftGuard, hasHead: boolean, current: string | null) {
  checkDeadline(guard.authorizedUntil);
  if (guard.uncommittedOnly && hasHead)
    throw new ConflictError("committed runtime requires release workflow");
  if (guard.expectedDigest !== undefined && guard.expectedDigest !== current)
    throw new ConflictError("draft changed since review");
}

interface Upload extends RuntimeScope {
  readonly authorizedUntil?: number;
  readonly tokenId: string;
  readonly sha256: string;
}
const uploadTTL = 60 * 60 * 1000;

export interface MetadataStore {
  /** Older injected adapters still use the awaited post-write audit path. */
  readonly transactionalAudit?: boolean;
  upsertFile(
    path: string,
    body: Buffer,
    uploadedBy: string | null,
    guard?: DraftGuard,
  ): Promise<FileRecord | null>;
  markDeleted(path: string, guard?: DraftGuard): Promise<void>;
  getFile(path: string): Promise<FileRecord | null>;
  listFiles(org: string, repo?: string, runtime?: string): Promise<readonly FileRecord[]>;
  stageUpload(input: Upload): Promise<void>;
  hasUpload(input: Upload): Promise<boolean>;
  commitVersion(input: CommitInput, event?: AuditEntry): Promise<CommitRuntimeVersionResult>;
  head(org: string, repo: string, runtime: string): Promise<RuntimeVersion | null>;
  heads(org: string, repo?: string, runtime?: string): Promise<readonly RuntimeVersion[]>;
  version(scope: RuntimeScope, hash: string): Promise<RuntimeVersion | null>;
  headFile(
    org: string,
    repo: string,
    runtime: string,
    path: string,
  ): Promise<RuntimeVersionFile | null>;
  hasHead(org: string, repo: string, runtime: string): Promise<boolean>;
  committedPaths(org: string, repo: string, runtime?: string): Promise<readonly string[]>;
  versions(org: string, repo: string, runtime: string): Promise<readonly RuntimeVersion[]>;
}

export class SqliteMetadataStore implements MetadataStore {
  readonly transactionalAudit = true;
  constructor(private readonly db: DB) {}
  private edit<T>(path: string, guard: DraftGuard, apply: () => T): T {
    return this.db
      .transaction(() => {
        const [org, repo, runtime] = path.split("/");
        const current = getFileRecord(this.db, path);
        checkEdit(
          guard,
          !!runtime && hasRuntimeHead(this.db, org, repo, runtime),
          current?.deletedAt === null ? current.sha256 : null,
        );
        this.db.prepare("DELETE FROM public_files WHERE path=?").run(path);
        const result = apply();
        if (guard.audit) recordAudit(this.db, guard.audit);
        checkDeadline(guard.authorizedUntil);
        return result;
      })
      .immediate();
  }
  async upsertFile(path: string, body: Buffer, uploadedBy: string | null, guard: DraftGuard = {}) {
    return this.edit(path, guard, () => upsertFileRecord(this.db, path, body, uploadedBy));
  }
  async markDeleted(path: string, guard: DraftGuard = {}) {
    this.edit(path, guard, () => markFileDeleted(this.db, path));
  }
  async getFile(path: string) {
    return getFileRecord(this.db, path);
  }
  async listFiles(org: string, repo?: string, runtime?: string) {
    return listFileRecords(this.db, org, repo, runtime);
  }
  async stageUpload(u: Upload) {
    this.db
      .transaction(() => {
        checkDeadline(u.authorizedUntil);
        this.db
          .prepare(
            `INSERT INTO runtime_uploads (org,repo,runtime,token_id,sha256,expires_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(org,repo,runtime,token_id,sha256)
        DO UPDATE SET expires_at=excluded.expires_at`,
          )
          .run(u.org, u.repo, u.runtime, u.tokenId, u.sha256, Date.now() + uploadTTL);
        checkDeadline(u.authorizedUntil);
      })
      .immediate();
  }
  async hasUpload(u: Upload) {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM runtime_uploads WHERE org=? AND repo=? AND runtime=?
      AND token_id=? AND sha256=? AND expires_at>?`,
        )
        .get(u.org, u.repo, u.runtime, u.tokenId, u.sha256, Date.now()),
    );
  }
  async commitVersion(input: CommitInput, event?: AuditEntry) {
    return this.db
      .transaction(() => {
        const result = commitRuntimeVersion(this.db, input);
        if (event) recordAudit(this.db, { ...event, status: result.created ? 201 : 200 });
        checkApprovalDeadline(input);
        return result;
      })
      .immediate();
  }
  async head(org: string, repo: string, runtime: string) {
    return getRuntimeHead(this.db, org, repo, runtime);
  }
  async heads(org: string, repo?: string, runtime?: string) {
    const rows = this.db
      .prepare(
        `SELECT * FROM runtime_heads WHERE org=? AND (? IS NULL OR repo=?) AND (? IS NULL OR runtime=?)`,
      )
      .all(org, repo ?? null, repo ?? null, runtime ?? null, runtime ?? null) as RuntimeScope[];
    return rows.map((r) => getRuntimeHead(this.db, r.org, r.repo, r.runtime)!);
  }
  async version(scope: RuntimeScope, hash: string) {
    return getRuntimeVersion(this.db, scope, hash);
  }
  async headFile(org: string, repo: string, runtime: string, path: string) {
    return getRuntimeHeadFile(this.db, org, repo, runtime, path);
  }
  async hasHead(org: string, repo: string, runtime: string) {
    return hasRuntimeHead(this.db, org, repo, runtime);
  }
  async committedPaths(org: string, repo: string, runtime?: string) {
    return listCommittedStoragePaths(this.db, org, repo, runtime);
  }
  async versions(org: string, repo: string, runtime: string) {
    return listRuntimeVersions(this.db, org, repo, runtime);
  }
}

export class PostgresMetadataStore implements MetadataStore {
  readonly transactionalAudit = true;
  constructor(private readonly sql: postgres.Sql) {}
  private async edit<T>(
    path: string,
    guard: DraftGuard,
    apply: (tx: postgres.TransactionSql) => Promise<T>,
  ) {
    const [org, repo, runtime] = path.split("/");
    return this.sql.begin(async (tx) => {
      const prefix = runtimePrefix({ org, repo, runtime });
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${prefix}, 0))`;
      const [head] =
        await tx`SELECT version_hash FROM runtime_heads WHERE org=${org} AND repo=${repo} AND runtime=${runtime}`;
      const [current] =
        await tx`SELECT sha256 FROM file_records WHERE path=${path} AND deleted_at IS NULL`;
      checkEdit(guard, !!head, current?.sha256 ?? null);
      await tx`DELETE FROM public_files WHERE path=${path}`;
      const result = await apply(tx);
      if (guard.audit) await appendPostgresAudit(tx, guard.audit);
      checkDeadline(guard.authorizedUntil);
      return result;
    });
  }
  async upsertFile(
    path: string,
    body: Buffer,
    uploadedBy: string | null,
    guard: DraftGuard = {},
  ): Promise<FileRecord | null> {
    const parts = path.split("/");
    const [org, repo, runtime, ...rest] = parts;
    if (!org || !repo || !runtime || !rest.length) return null;
    const now = Date.now();
    const sha256 = digest(body);
    return this.edit(path, guard, async (tx) => {
      const [row] =
        await tx`INSERT INTO file_records (path,org,repo,runtime,rel_path,size,sha256,uploaded_by,created_at,updated_at,deleted_at)
      VALUES (${path},${org},${repo},${runtime},${rest.join("/")},${body.length},${sha256},${uploadedBy},${now},${now},NULL)
      ON CONFLICT(path) DO UPDATE SET size=excluded.size,sha256=excluded.sha256,uploaded_by=excluded.uploaded_by,updated_at=excluded.updated_at,deleted_at=NULL RETURNING *`;
      return fileRow(row);
    });
  }
  async markDeleted(path: string, guard: DraftGuard = {}) {
    if (path.split("/").length < 4) return;
    await this.edit(path, guard, async (tx) => {
      const now = Date.now();
      await tx`UPDATE file_records SET deleted_at=${now},updated_at=${now} WHERE path=${path}`;
    });
  }
  async getFile(path: string) {
    const [row] = await this.sql`SELECT * FROM file_records WHERE path=${path}`;
    return row ? fileRow(row) : null;
  }
  async listFiles(org: string, repo?: string, runtime?: string) {
    const rows =
      repo && runtime
        ? await this
            .sql`SELECT * FROM file_records WHERE org=${org} AND repo=${repo} AND runtime=${runtime} AND deleted_at IS NULL ORDER BY path`
        : repo
          ? await this
              .sql`SELECT * FROM file_records WHERE org=${org} AND repo=${repo} AND deleted_at IS NULL ORDER BY path`
          : await this
              .sql`SELECT * FROM file_records WHERE org=${org} AND deleted_at IS NULL ORDER BY path`;
    return rows.map(fileRow);
  }
  async stageUpload(u: Upload) {
    await this.sql.begin(async (tx) => {
      checkDeadline(u.authorizedUntil);
      await tx`INSERT INTO runtime_uploads (org,repo,runtime,token_id,sha256,expires_at)
        VALUES (${u.org},${u.repo},${u.runtime},${u.tokenId},${u.sha256},${Date.now() + uploadTTL})
        ON CONFLICT(org,repo,runtime,token_id,sha256) DO UPDATE SET expires_at=excluded.expires_at`;
      checkDeadline(u.authorizedUntil);
    });
  }
  async hasUpload(u: Upload) {
    const [row] = await this.sql`SELECT 1 FROM runtime_uploads WHERE org=${u.org} AND repo=${u.repo}
      AND runtime=${u.runtime} AND token_id=${u.tokenId} AND sha256=${u.sha256} AND expires_at>${Date.now()}`;
    return Boolean(row);
  }
  async commitVersion(input: CommitInput, event?: AuditEntry): Promise<CommitRuntimeVersionResult> {
    const { files, treeHash, versionHash: hash } = prepareCommit(input);
    return this.sql.begin(async (tx) => {
      // FOR UPDATE alone cannot lock an absent row. Take a transaction-scoped
      // namespace lock before the READ COMMITTED snapshot used for the CAS.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${runtimePrefix(input)}, 0))`;
      const [head] = await tx`SELECT v.* FROM runtime_heads h LEFT JOIN runtime_versions v
          ON v.hash=h.version_hash AND v.org=h.org AND v.repo=h.repo AND v.runtime=h.runtime
          WHERE h.org=${input.org} AND h.repo=${input.repo} AND h.runtime=${input.runtime} FOR UPDATE OF h`;
      if (head && !head.hash) throw new ConflictError("invalid runtime head binding");
      if (input.restoredFrom) {
        const [row] =
          await tx`SELECT * FROM runtime_versions WHERE org=${input.org} AND repo=${input.repo} AND runtime=${input.runtime} AND hash=${input.restoredFrom}`;
        if (!row || !identicalTree(files, await pgVersion(tx, row)))
          throw new ConflictError("invalid restore source");
      }
      const currentHash = head?.hash ?? null;
      checkHead(input, currentHash);
      const rows =
        await tx`SELECT rel_path,sha256,size FROM file_records WHERE org=${input.org} AND repo=${input.repo} AND runtime=${input.runtime} AND deleted_at IS NULL FOR UPDATE`;
      const prior = head ? await pgVersion(tx, head) : null;
      guardDraft(
        input,
        rows.map((r) => ({ path: r.rel_path, sha256: r.sha256, size: Number(r.size) })),
        prior,
      );
      if (prior && identicalTree(files, prior)) {
        if (event) await appendPostgresAudit(tx, { ...event, status: 200 });
        checkApprovalDeadline(input);
        return { created: false, version: prior };
      }
      const createdAt = Math.max(Date.now(), Number(head?.created_at ?? 0) + 1);
      await tx`INSERT INTO runtime_versions (hash,short_hash,tree_hash,parent_hash,org,repo,runtime,created_at,created_by,restored_from) VALUES (${hash},${hash.slice(0, 12)},${treeHash},${currentHash},${input.org},${input.repo},${input.runtime},${createdAt},${input.createdBy},${input.restoredFrom ?? null})`;
      await tx`UPDATE file_records SET deleted_at=${createdAt},updated_at=${createdAt} WHERE org=${input.org} AND repo=${input.repo} AND runtime=${input.runtime} AND deleted_at IS NULL`;
      for (const file of files) {
        await tx`INSERT INTO runtime_version_files (version_hash,path,sha256,size) VALUES (${hash},${file.path},${file.sha256},${file.size})`;
        const path = `${runtimePrefix(input)}/${file.path}`;
        await tx`INSERT INTO file_records (path,org,repo,runtime,rel_path,size,sha256,uploaded_by,created_at,updated_at,deleted_at)
          VALUES (${path},${input.org},${input.repo},${input.runtime},${file.path},${file.size},${file.sha256},${input.createdBy},${createdAt},${createdAt},NULL)
          ON CONFLICT(path) DO UPDATE SET size=excluded.size,sha256=excluded.sha256,uploaded_by=excluded.uploaded_by,updated_at=excluded.updated_at,deleted_at=NULL`;
      }
      await tx`DELETE FROM public_files WHERE path IN (SELECT path FROM file_records WHERE org=${input.org} AND repo=${input.repo} AND runtime=${input.runtime})`;
      await tx`INSERT INTO runtime_heads (org,repo,runtime,version_hash) VALUES (${input.org},${input.repo},${input.runtime},${hash}) ON CONFLICT(org,repo,runtime) DO UPDATE SET version_hash=excluded.version_hash`;
      if (event) await appendPostgresAudit(tx, { ...event, status: 201 });
      checkApprovalDeadline(input);
      return {
        created: true,
        version: {
          hash,
          shortHash: hash.slice(0, 12),
          treeHash,
          parentHash: currentHash,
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
  }
  async heads(org: string, repo?: string, runtime?: string) {
    const rows = await this.sql`SELECT v.* FROM runtime_heads h LEFT JOIN runtime_versions v
      ON v.hash=h.version_hash AND v.org=h.org AND v.repo=h.repo AND v.runtime=h.runtime
      WHERE h.org=${org} AND (${repo ?? null}::text IS NULL OR h.repo=${repo ?? null}) AND (${runtime ?? null}::text IS NULL OR h.runtime=${runtime ?? null})`;
    if (rows.some((row) => !row.hash)) throw new ConflictError("invalid runtime head binding");
    return Promise.all(rows.map((row) => pgVersion(this.sql, row)));
  }
  async version(scope: RuntimeScope, hash: string) {
    const [row] = await this
      .sql`SELECT * FROM runtime_versions WHERE org=${scope.org} AND repo=${scope.repo} AND runtime=${scope.runtime} AND hash=${hash}`;
    return row ? pgVersion(this.sql, row) : null;
  }
  async head(org: string, repo: string, runtime: string) {
    const [r] = await this.sql`SELECT v.* FROM runtime_heads h LEFT JOIN runtime_versions v
      ON v.hash=h.version_hash AND v.org=h.org AND v.repo=h.repo AND v.runtime=h.runtime
      WHERE h.org=${org} AND h.repo=${repo} AND h.runtime=${runtime}`;
    if (r && !r.hash) throw new ConflictError("invalid runtime head binding");
    return r ? pgVersion(this.sql, r) : null;
  }
  async headFile(org: string, repo: string, runtime: string, path: string) {
    const [r] = await this.sql`SELECT v.hash,f.path,f.sha256,f.size FROM runtime_heads h
      LEFT JOIN runtime_versions v ON v.hash=h.version_hash AND v.org=h.org AND v.repo=h.repo AND v.runtime=h.runtime
      LEFT JOIN runtime_version_files f ON f.version_hash=v.hash AND f.path=${path}
      WHERE h.org=${org} AND h.repo=${repo} AND h.runtime=${runtime}`;
    if (r && !r.hash) throw new ConflictError("invalid runtime head binding");
    return r?.path ? { path: r.path, sha256: r.sha256, size: Number(r.size) } : null;
  }
  async hasHead(org: string, repo: string, runtime: string) {
    const [r] = await this
      .sql`SELECT 1 FROM runtime_heads WHERE org=${org} AND repo=${repo} AND runtime=${runtime}`;
    return Boolean(r);
  }
  async committedPaths(org: string, repo: string, runtime?: string) {
    const rows = await this.sql`SELECT h.runtime,v.hash,f.path FROM runtime_heads h
      LEFT JOIN runtime_versions v ON v.hash=h.version_hash AND v.org=h.org AND v.repo=h.repo AND v.runtime=h.runtime
      LEFT JOIN runtime_version_files f ON f.version_hash=v.hash
      WHERE h.org=${org} AND h.repo=${repo} AND (${runtime ?? null}::text IS NULL OR h.runtime=${runtime ?? null})
      ORDER BY h.runtime,f.path`;
    return rows.flatMap((row) => {
      if (!row.hash) throw new ConflictError("invalid runtime head binding");
      return row.path === null ? [] : [`${org}/${repo}/${row.runtime}/${row.path}`];
    });
  }
  async versions(org: string, repo: string, runtime: string) {
    const rows = await this
      .sql`SELECT * FROM runtime_versions WHERE org=${org} AND repo=${repo} AND runtime=${runtime} ORDER BY created_at DESC`;
    return Promise.all(rows.map((r) => pgVersion(this.sql, r)));
  }
}

function fileRow(r: any): FileRecord {
  return {
    path: r.path,
    org: r.org,
    repo: r.repo,
    runtime: r.runtime,
    relPath: r.rel_path,
    size: Number(r.size),
    sha256: r.sha256,
    uploadedBy: r.uploaded_by,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAt: r.deleted_at === null ? null : Number(r.deleted_at),
  };
}
async function pgVersion(
  sql: postgres.Sql | postgres.TransactionSql,
  r: any,
): Promise<RuntimeVersion> {
  const rows =
    await sql`SELECT path,sha256,size FROM runtime_version_files WHERE version_hash=${r.hash} ORDER BY path`;
  return {
    hash: r.hash,
    shortHash: r.short_hash,
    treeHash: r.tree_hash,
    parentHash: r.parent_hash,
    org: r.org,
    repo: r.repo,
    runtime: r.runtime,
    createdAt: Number(r.created_at),
    createdBy: r.created_by,
    restoredFrom: r.restored_from,
    files: rows.map((x) => ({ path: x.path, sha256: x.sha256, size: Number(x.size) })),
  };
}
function digest(v: string | Buffer) {
  return createHash("sha256").update(v).digest("hex");
}
