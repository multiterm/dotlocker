// #region -- Server-side public surface --------------------

export { openDb } from "./db.js";
export type { ReleaseEvidenceReader } from "./release-policy.js";
export { signedReleaseEvidence } from "./signed-evidence.js";
export type { DB } from "./db.js";
export { openServiceDb, assertSqliteSchema } from "./db/sqlite.js";
export { openPostgresDb, assertPostgresSchema, developmentPostgresTls } from "./db/postgres.js";
export { initializeDevelopmentPostgres, migratePostgres } from "./db/postgres-migrate.js";
export type { PgDB } from "./db/postgres.js";

export {
  createUser,
  verifyUserEmail,
  getUser,
  listUsers,
  assertUserPassword,
  beginTotpSetup,
  enableTotp,
  isTotpEnabled,
  verifyTotpForUser,
} from "./users.js";
export type { UserRecord, CreateUserInput } from "./users.js";

export {
  upsertService,
  getService,
  maybeGetService,
  listServices,
  serviceWarningForRequest,
} from "./services.js";
export type { ServiceRecord, UpsertServiceInput } from "./services.js";

export {
  createOrg,
  listOrgs,
  mintToken,
  verifyToken,
  listTokens,
  updateTokenScopes,
  revokeToken,
} from "./tokens.js";
export type { TokenRecord, MintTokenInput, MintTokenResult } from "./tokens.js";

export { FileStore } from "./files.js";
export type { FileStoreOptions } from "./files.js";
export {
  FilesystemObjectStore,
  S3ObjectStore,
  objectStoreFromEnvironment,
} from "./object-store.js";
export type { ObjectStore, S3ObjectStoreOptions } from "./object-store.js";
export { SqliteMetadataStore, PostgresMetadataStore } from "./metadata-store.js";
export type { MetadataStore } from "./metadata-store.js";

export {
  grantOrgAdmin,
  grantRepo,
  grantRuntime,
  listOrgGrants,
  listUserGrants,
  revokeGrant,
  authorizeGrant,
  isOrgAdmin,
} from "./grants.js";
export type { GrantAccess, GrantRecord } from "./grants.js";

export {
  upsertFileRecord,
  getFileRecord,
  listFileRecords,
  markFileDeleted,
} from "./file-records.js";
export type { FileRecord } from "./file-records.js";

export {
  commitRuntimeVersion,
  getRuntimeHead,
  getRuntimeHeadFile,
  hasRuntimeHead,
  listCommittedStoragePaths,
  listRuntimeVersions,
  SHORT_VERSION_LENGTH,
} from "./runtime-versions.js";
export type {
  RuntimeVersion,
  RuntimeVersionFile,
  CommitRuntimeVersionResult,
} from "./runtime-versions.js";

export { recordAudit, recentAudit } from "./audit.js";
export type { AuditAction, AuditEntry } from "./audit.js";

export {
  createWebhook,
  updateWebhook,
  deleteWebhook,
  listWebhooks,
  listWebhookDeliveries,
} from "./webhooks.js";
export type { WebhookRecord, WebhookDelivery } from "./webhooks.js";
export { operationsStore, type OperationsStore } from "./operations-store.js";
export { webhookBatch } from "./webhook-worker.js";
export type { Backend } from "./db/backend.js";
export { retentionPreview, type BlobInfo, type BlobInventory } from "./retention.js";
export { authMutations, type AuthMutations } from "./auth-mutations.js";

export { buildServer, type BuildServerOptions } from "./http.js";

export { operatorCommands } from "./cli.js";

// #endregion ------------------------------------------------
