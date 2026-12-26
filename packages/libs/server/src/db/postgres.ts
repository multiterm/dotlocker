// #region -- Drizzle/Postgres connection -------------------

import postgres from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import * as schema from "./schema.js";

export type PgDB = PostgresJsDatabase<typeof schema>;

export interface OpenPostgresOptions {
  readonly url?: string;
  readonly max?: number;
}

// Validate the installed schema without acquiring DDL privileges, reading rows or
// repairing a partially applied migration on a service connection.
export async function assertPostgresSchema(sql: postgres.Sql): Promise<void> {
  try {
    await sql`SELECT u.keyname_subject, u.totp_secret, u.totp_enabled_at, t.service, a.warning, p.sha256,
      f.deleted_at, v.restored_from, h.version_hash, b.expires_at, r.sha256, w.enabled,
      w.signing_secret, w.url, w.events, w.last_delivered_at, w.last_status, d.status, d.payload,
      d.webhook_id, d.destination_hash, d.attempts, d.available_at, d.lease_id, d.completed_at,
      d.response_status, s.auth_token_id, g.access, o.name, m.role, j.access, l.allowed_sources
      FROM users u, auth_tokens t, audit a, public_files p, file_records f,
      runtime_versions v, runtime_heads h, runtime_uploads b, runtime_version_files r,
      webhook_endpoints w, webhook_deliveries d, refresh_tokens s, runtime_grants g,
      orgs o, org_memberships m, repo_grants j, services l WHERE FALSE`;
  } catch {
    throw new Error(
      "PostgreSQL unavailable or incompatible schema; review migrations before startup",
    );
  }
}

export async function openPostgresDb(
  options: OpenPostgresOptions = {},
): Promise<{ db: PgDB; client: postgres.Sql }> {
  const url =
    options.url ??
    process.env.DOTLOCKER_DATABASE_URL ??
    process.env.PLUTO_DATABASE_URL ??
    process.env.DATABASE_URL;
  if (!url)
    throw new Error(
      "PLUTO_DATABASE_URL or DATABASE_URL is required for Postgres-backed Pluto auth",
    );
  const client = postgres(url, { max: options.max ?? 10, connect_timeout: 5 });
  try {
    await assertPostgresSchema(client);
    return { db: drizzle(client, { schema }), client };
  } catch (error) {
    await client.end({ timeout: 1 });
    throw error;
  }
}

// #endregion ------------------------------------------------
