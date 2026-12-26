import { randomBytes } from "node:crypto";
import { ConflictError, runtimePrefix } from "@dotlocker/shared";
import type { Backend } from "./db/backend.js";
import { checkDeadline } from "./authorization.js";
import { recordAudit, type AuditWrite } from "./audit.js";
import { appendPostgresAudit } from "./operations-store.js";
import type { FileRecord } from "./file-records.js";

export interface Share {
  id: string;
  path: string;
  sha256: string | null;
}
export interface ShareStore {
  byId(id: string): Promise<Share | null>;
  byPath(path: string): Promise<Share | null>;
  publish(
    record: FileRecord,
    actor: string | null,
    event: AuditWrite,
    authorizedUntil?: number,
  ): Promise<string>;
  revoke(path: string, event: AuditWrite): Promise<void>;
}

// A share only authorizes the exact bytes reviewed. Legacy rows with no digest
// remain revocable but require a new explicit publish before they can be read.
export function shareStore({ db, sql }: Backend): ShareStore {
  return {
    async byId(id) {
      if (sql)
        return (
          (await sql<Share[]>`SELECT id,path,sha256 FROM public_files WHERE id=${id}`)[0] ?? null
        );
      return (
        db.prepare<[string], Share>("SELECT id,path,sha256 FROM public_files WHERE id=?").get(id) ??
        null
      );
    },
    async byPath(path) {
      if (sql)
        return (
          (await sql<Share[]>`SELECT id,path,sha256 FROM public_files WHERE path=${path}`)[0] ??
          null
        );
      return (
        db
          .prepare<[string], Share>("SELECT id,path,sha256 FROM public_files WHERE path=?")
          .get(path) ?? null
      );
    },
    async publish(file, actor, event, authorizedUntil) {
      const { path, org, sha256 } = file;
      const id = randomBytes(16).toString("hex");
      const now = Date.now();
      if (sql)
        return sql.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtextextended(${runtimePrefix(file)},0))`;
          checkDeadline(authorizedUntil);
          const [row] = await tx`INSERT INTO public_files (id,path,org,sha256,created_at,created_by)
          SELECT ${id},f.path,f.org,f.sha256,${now},${actor} FROM file_records f
          LEFT JOIN runtime_heads h USING(org,repo,runtime)
          WHERE f.path=${path} AND f.org=${org} AND f.deleted_at IS NULL AND f.sha256=${sha256} AND h.version_hash IS NULL
          ON CONFLICT(path) DO UPDATE SET id=excluded.id,sha256=excluded.sha256,created_at=excluded.created_at,created_by=excluded.created_by RETURNING id`;
          if (!row) throw new ConflictError("asset changed");
          await appendPostgresAudit(tx, event);
          checkDeadline(authorizedUntil);
          return id;
        });
      return db
        .transaction(() => {
          const result = db
            .prepare(
              `INSERT INTO public_files (id,path,org,sha256,created_at,created_by)
        SELECT ?,f.path,f.org,f.sha256,?,? FROM file_records f LEFT JOIN runtime_heads h USING(org,repo,runtime)
        WHERE f.path=? AND f.org=? AND f.deleted_at IS NULL AND f.sha256=? AND h.version_hash IS NULL
        ON CONFLICT(path) DO UPDATE SET id=excluded.id,sha256=excluded.sha256,created_at=excluded.created_at,created_by=excluded.created_by`,
            )
            .run(id, now, actor, path, org, sha256);
          if (!result.changes) throw new ConflictError("asset changed");
          recordAudit(db, event);
          checkDeadline(authorizedUntil);
          return id;
        })
        .immediate();
    },
    async revoke(path, event) {
      if (sql) {
        await sql.begin(async (tx) => {
          await tx`DELETE FROM public_files WHERE path=${path} AND org=${event.org}`;
          await appendPostgresAudit(tx, event);
        });
      } else
        db.transaction(() => {
          db.prepare("DELETE FROM public_files WHERE path=? AND org=?").run(path, event.org);
          recordAudit(db, event);
        }).immediate();
    },
  };
}
