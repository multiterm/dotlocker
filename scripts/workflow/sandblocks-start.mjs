#!/usr/bin/env node
import { access, constants, mkdir } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Every Sandblocks environment requires both remote stores. Startup never
// applies DDL or unpacks an archive into a running service.
export function managedDataDirectory(env) {
  if (env.DOTLOCKER_BOOTSTRAP_ARCHIVE_URL || env.PLUTO_BOOTSTRAP_ARCHIVE_URL)
    throw new Error("Archive import requires a separate reviewed migration");
  for (const key of [
    "DOTLOCKER_DATA_DIR",
    "DOTLOCKER_DATABASE_URL",
    "DOTLOCKER_S3_ENDPOINT",
    "DOTLOCKER_S3_BUCKET",
    "DOTLOCKER_S3_ACCESS_KEY",
    "DOTLOCKER_S3_SECRET_KEY",
  ]) {
    if (!env[key]?.trim()) throw new Error(`Missing managed storage binding: ${key}`);
  }
  if (!isAbsolute(env.DOTLOCKER_DATA_DIR)) throw new Error("Expected absolute data directory");
  const database = URL.parse(env.DOTLOCKER_DATABASE_URL);
  if (!database?.hostname || !["postgres:", "postgresql:"].includes(database.protocol))
    throw new Error("Invalid managed database binding");
  const endpoint = URL.parse(env.DOTLOCKER_S3_ENDPOINT);
  if (
    !endpoint ||
    !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error("Invalid managed object storage binding");
  if (env.DOTLOCKER_TENANCY_MODE !== undefined && env.DOTLOCKER_TENANCY_MODE !== "enforce")
    throw new Error("Managed service requires app-scoped authorization");
  return resolve(env.DOTLOCKER_DATA_DIR);
}

export async function startManaged(checkTarget) {
  try {
    const data = managedDataDirectory(process.env);
    const development =
      process.env.SANDBLOCKS_DEVELOPMENT === "true" || process.env.SANDBLOCKS_RUNTIME === "dev";
    if (development && !checkTarget) throw new Error("Development requires target validation");
    checkTarget?.(process.env);
    // Missing private bindings must deny access, never enable standalone keys.
    process.env.DOTLOCKER_TENANCY_MODE = "enforce";
    await mkdir(data, { recursive: true, mode: 0o700 });
    await access(data, constants.R_OK | constants.W_OK | constants.X_OK);
    const cli = resolve(import.meta.dirname, "../../packages/libs/cli/dist/cli.js");
    process.argv = [process.execPath, cli, "serve"];
    await import(pathToFileURL(cli).href);
  } catch {
    process.stderr.write(
      "Dotlocker startup failed; check managed storage, schema and service build.\n",
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await startManaged();
}
