import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startManaged } from "./sandblocks-start.mjs";

// These checks prevent accidental target substitution, not credential reuse.
// The operator must also verify the server identity, role grants and bucket ACL.
export function assertDevelopmentDatabase(value, role) {
  const database = URL.parse(value ?? "");
  if (
    !database?.hostname ||
    !["postgres:", "postgresql:"].includes(database.protocol) ||
    !/^[a-zA-Z0-9.-]+$/.test(database.hostname) ||
    database.href !== value ||
    database.username !== role ||
    !database.password ||
    database.pathname !== "/dotlocker_dev" ||
    database.search !== "?sslmode=verify-full" ||
    database.hash
  )
    throw new Error("Expected the development database and role");
}

export function assertDevelopmentStorage(env) {
  const selectors = [
    env.SANDBLOCKS_ENVIRONMENT,
    env.DOTLOCKER_RUNTIME_ENV,
    env.PLUTO_RUNTIME_ENV,
    env.DOTLOCKER_RUNTIME,
    env.PLUTO_RUNTIME,
    env.ENVX_ENV,
    env.ENVX_RUNTIME,
  ];
  if (
    selectors.some((v) => v !== undefined && v !== "dev" && v !== "development") ||
    env.SANDBLOCKS_RUNTIME !== "dev" ||
    env.SANDBLOCKS_DEVELOPMENT !== "true" ||
    env.SANDBLOCKS_SERVICE_ID !== "dotlocker" ||
    env.DATABASE_URL !== undefined ||
    env.PLUTO_DATABASE_URL !== undefined ||
    env.DOTLOCKER_MIGRATION_DATABASE_URL !== undefined ||
    Object.keys(env).some((key) => /^PG[A-Z]/.test(key)) ||
    env.NODE_TLS_REJECT_UNAUTHORIZED === "0"
  )
    throw new Error("Expected isolated Dotlocker development bindings");

  assertDevelopmentDatabase(env.DOTLOCKER_DATABASE_URL, "dotlocker_dev_api");
  const endpoint = URL.parse(env.DOTLOCKER_S3_ENDPOINT ?? "");
  if (
    endpoint?.protocol !== "https:" ||
    ![endpoint.origin, endpoint.origin + "/"].includes(env.DOTLOCKER_S3_ENDPOINT) ||
    !/^dotlocker-dev(?:-[a-f0-9]{8,32})?$/.test(env.DOTLOCKER_S3_BUCKET ?? "")
  )
    throw new Error("Expected the development object store");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await startManaged(assertDevelopmentStorage);
}
