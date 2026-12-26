import { ConfigError } from "@dotlocker/shared";
import type postgres from "postgres";
import { assertPostgresSchema, openPostgresDb } from "./postgres.js";
import { assertSqliteSchema, openReadOnlyDb, openServiceDb, type DB } from "./sqlite.js";

// The two handles cannot coexist. A configured PostgreSQL authority never needs
// a local SQLite file, including for audit, delivery, shares or readiness.
export type Backend = { db: DB; sql?: never } | { db?: never; sql: postgres.Sql };

export function databaseUrl(): string | undefined {
  const value =
    process.env.DOTLOCKER_DATABASE_URL ??
    process.env.PLUTO_DATABASE_URL ??
    process.env.DATABASE_URL;
  if (value === undefined) return undefined;
  const url = URL.parse(value);
  if (!url?.hostname || !["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new ConfigError("PLUTO_CONFIG_INVALID", "Invalid PostgreSQL binding");
  }
  return value;
}

export async function openBackend(options: {
  db?: DB;
  sqlitePath?: string;
  readOnlySqlite?: boolean;
}) {
  const url = databaseUrl();
  if (url !== undefined) {
    const { client } = await openPostgresDb({ url });
    return { backend: { sql: client } as Backend, close: () => client.end({ timeout: 5 }) };
  }
  const open = options.readOnlySqlite ? openReadOnlyDb : openServiceDb;
  const db = options.db ?? (options.sqlitePath ? open(options.sqlitePath) : undefined);
  if (!db) throw new ConfigError("PLUTO_CONFIG_MISSING", "Missing database");
  return {
    backend: { db } as Backend,
    async close() {
      if (!options.db && db.open) db.close();
    },
  };
}

export async function assertBackend({ db, sql }: Backend): Promise<void> {
  if (sql) await assertPostgresSchema(sql);
  else assertSqliteSchema(db);
}
