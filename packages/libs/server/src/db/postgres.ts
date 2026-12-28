// #region -- Drizzle/Postgres connection -------------------

import { checkServerIdentity, type ConnectionOptions } from "node:tls";
import postgres from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import * as schema from "./schema.js";

export type PgDB = PostgresJsDatabase<typeof schema>;

export interface OpenPostgresOptions {
  readonly url?: string;
  readonly max?: number;
}

// postgres.js upgrades an existing socket without SNI for IP literals. Node can
// then pass "localhost" to the verifier. Check the approved URL host instead,
// without setting an IP as SNI or disabling certificate chain validation.
export function developmentPostgresTls(url: string): ConnectionOptions {
  const target = URL.parse(url);
  if (
    !target?.hostname ||
    !["postgres:", "postgresql:"].includes(target.protocol) ||
    !/^[a-zA-Z0-9.-]+$/.test(target.hostname) ||
    target.search !== "?sslmode=verify-full"
  )
    throw new Error("Expected a single verified development PostgreSQL host");
  const { hostname } = target;
  return {
    rejectUnauthorized: true,
    checkServerIdentity: (_host, cert) => checkServerIdentity(hostname, cert),
  };
}

// URL checks alone cannot detect a proxy substituting a different database or
// role, or a service login that was accidentally given the owner's privileges.
async function assertDevelopmentLogin(sql: postgres.Sql): Promise<void> {
  const [target] = await sql`
    SELECT current_database() = 'dotlocker_dev' AND current_schema() = 'public'
       AND current_user = 'dotlocker_dev_api' AND session_user = current_user
       AND pg_get_userbyid(d.datdba) = 'dotlocker_dev_owner'
       AND NOT pg_is_in_recovery() AND NOT current_setting('transaction_read_only')::boolean
       AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
       AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
       AND NOT has_database_privilege(current_database(), 'CREATE')
       AND NOT has_schema_privilege('public', 'CREATE') AS admitted
    FROM pg_roles r, pg_database d
    WHERE r.rolname = current_user AND d.datname = current_database()`;
  if (target?.admitted !== true) throw new Error("Unexpected development database or privileges");
}

// Validate startup and readiness without acquiring DDL privileges, reading
// product rows or repairing a partially applied migration.
export async function assertPostgresSchema(
  sql: postgres.Sql,
  { development = process.env.SANDBLOCKS_DEVELOPMENT === "true" } = {},
): Promise<void> {
  try {
    if (development) await assertDevelopmentLogin(sql);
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
  const client = postgres(url, {
    max: options.max ?? 10,
    connect_timeout: 5,
    ...(process.env.SANDBLOCKS_DEVELOPMENT === "true" && { ssl: developmentPostgresTls(url) }),
  });
  try {
    await assertPostgresSchema(client);
    return { db: drizzle(client, { schema }), client };
  } catch (error) {
    await client.end({ timeout: 1 });
    throw error;
  }
}

// #endregion ------------------------------------------------
