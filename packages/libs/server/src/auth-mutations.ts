import type { TokenScope } from "@dotlocker/shared";
import { recordAudit, type AuditWrite } from "./audit.js";
import {
  createSqliteOrganization,
  postgresAuthStore,
  switchSqliteTokenOrg,
  type AuthStore,
} from "./auth-store.js";
import type { Backend } from "./db/backend.js";
import type { DB } from "./db.js";
import { grantOrgAdmin, grantRepo, grantRuntime, revokeGrant } from "./grants.js";
import { appendPostgresAudit } from "./operations-store.js";
import { mintToken, revokeToken, updateTokenScopes, type MintTokenInput } from "./tokens.js";
import { createUser, verifyUserEmail, type CreateUserInput } from "./users.js";

// Never run async code inside better-sqlite3's synchronous transaction callback.
// PostgreSQL must use the transaction handle for every lookup and mutation.
export function authMutations(backend: Backend, injected?: AuthStore) {
  async function write<T>(
    event: AuditWrite | ((value: T) => AuditWrite),
    local: (db: DB) => T,
    remote: (auth: AuthStore) => Promise<T>,
  ): Promise<T> {
    const audit = (value: T) => (typeof event === "function" ? event(value) : event);
    if (backend.sql) {
      const { value } = await backend.sql.begin(async (tx) => {
        const value = await remote(postgresAuthStore(tx));
        await appendPostgresAudit(tx, audit(value));
        return { value };
      });
      return value;
    }
    const { db } = backend;
    if (injected) {
      // Legacy custom adapters have no shared transaction contract. Never
      // silently replace their writes with mutations against our own database.
      const value = await remote(injected);
      recordAudit(db, audit(value));
      return value;
    }
    return db
      .transaction(() => {
        const value = local(db);
        recordAudit(db, audit(value));
        return value;
      })
      .immediate();
  }

  return {
    mintToken(input: MintTokenInput, event: (id: string) => AuditWrite, priorSession?: string) {
      return write<ReturnType<typeof mintToken>>(
        ({ record }) => event(record.id),
        (db) => {
          const result = mintToken(db, input);
          if (priorSession) revokeToken(db, priorSession);
          return result;
        },
        async (auth) => {
          const result = await auth.mintToken(input);
          if (priorSession) await auth.revokeToken(priorSession);
          return result;
        },
      );
    },
    revokeToken(id: string, event: AuditWrite) {
      return write(
        event,
        (db) => revokeToken(db, id),
        (auth) => auth.revokeToken(id),
      );
    },
    updateTokenScopes(id: string, org: string, scopes: readonly TokenScope[], event: AuditWrite) {
      return write(
        event,
        (db) => updateTokenScopes(db, id, org, scopes),
        (auth) => auth.updateTokenScopes(id, org, scopes),
      );
    },
    switchTokenOrg(id: string, org: string, event: AuditWrite) {
      return write(
        event,
        (db) => switchSqliteTokenOrg(db, id, org),
        (auth) => auth.switchTokenOrg(id, org),
      );
    },
    createOrganization(org: string, owner: string, event: AuditWrite) {
      return write(
        event,
        (db) => createSqliteOrganization(db, org, owner),
        (auth) => auth.createOrganization(org, owner),
      );
    },
    createUser(input: CreateUserInput, event: AuditWrite) {
      return write(
        event,
        (db) => createUser(db, input),
        (auth) => auth.createUser(input),
      );
    },
    verifyUserEmail(email: string, event: AuditWrite) {
      return write(
        event,
        (db) => verifyUserEmail(db, email),
        (auth) => auth.verifyUserEmail(email),
      );
    },
    grantOrgAdmin(email: string, org: string, event: AuditWrite) {
      return write(
        event,
        (db) => grantOrgAdmin(db, email, org),
        (auth) => auth.grantOrgAdmin(email, org),
      );
    },
    grantRepo(input: Parameters<AuthStore["grantRepo"]>[0], event: AuditWrite) {
      return write(
        event,
        (db) => grantRepo(db, input),
        (auth) => auth.grantRepo(input),
      );
    },
    grantRuntime(input: Parameters<AuthStore["grantRuntime"]>[0], event: AuditWrite) {
      return write(
        event,
        (db) => grantRuntime(db, input),
        (auth) => auth.grantRuntime(input),
      );
    },
    revokeGrant(input: Parameters<AuthStore["revokeGrant"]>[0], event: AuditWrite) {
      return write(
        event,
        (db) => revokeGrant(db, input),
        (auth) => auth.revokeGrant(input),
      );
    },
  };
}
export type AuthMutations = ReturnType<typeof authMutations>;
