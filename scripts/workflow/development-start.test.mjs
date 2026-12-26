import test from "node:test";
import assert from "node:assert/strict";
import { assertDevelopmentDatabase, assertDevelopmentStorage } from "./development-start.mjs";
import { managedDataDirectory } from "./sandblocks-start.mjs";

const env = Object.freeze({
  SANDBLOCKS_RUNTIME: "dev",
  SANDBLOCKS_DEVELOPMENT: "true",
  SANDBLOCKS_SERVICE_ID: "dotlocker",
  DOTLOCKER_DATA_DIR: "/tmp/dotlocker",
  DOTLOCKER_DATABASE_URL:
    "postgresql://dotlocker_dev_api:fixture@db.invalid/dotlocker_dev?sslmode=verify-full",
  DOTLOCKER_S3_ENDPOINT: "https://objects.invalid",
  DOTLOCKER_S3_BUCKET: "dotlocker-dev",
  DOTLOCKER_S3_ACCESS_KEY: "synthetic",
  DOTLOCKER_S3_SECRET_KEY: "synthetic",
});

function check(overrides) {
  const input = { ...env, ...overrides };
  managedDataDirectory(input);
  assertDevelopmentStorage(input);
}

test("development admits dedicated PostgreSQL and S3, never implicit local storage", () => {
  check({});
  check({ SANDBLOCKS_ENVIRONMENT: "development", ENVX_ENV: "dev", NODE_ENV: "production" });
  check({ DOTLOCKER_S3_BUCKET: "dotlocker-dev-0e2fc373", DOTLOCKER_TENANCY_MODE: "enforce" });
  for (const key of Object.keys(env)) assert.throws(() => check({ [key]: undefined }));
});

test("development rejects ambiguous selectors, remote store substitution and auth downgrade", () => {
  for (const overrides of [
    { SANDBLOCKS_RUNTIME: "prod" },
    { SANDBLOCKS_ENVIRONMENT: "preview" },
    { DOTLOCKER_RUNTIME: "prod" },
    { ENVX_ENV: "preview" },
    { SANDBLOCKS_DEVELOPMENT: "false" },
    { SANDBLOCKS_SERVICE_ID: "other" },
    { PLUTO_DATABASE_URL: env.DOTLOCKER_DATABASE_URL },
    { DATABASE_URL: env.DOTLOCKER_DATABASE_URL },
    { DOTLOCKER_MIGRATION_DATABASE_URL: "forbidden" },
    { DOTLOCKER_BOOTSTRAP_ARCHIVE_URL: "forbidden" },
    { PLUTO_BOOTSTRAP_ARCHIVE_URL: "forbidden" },
    { DOTLOCKER_S3_BUCKET: "dotlocker-preview" },
    { DOTLOCKER_S3_BUCKET: "dotlocker-dev-prod" },
    { DOTLOCKER_S3_ENDPOINT: "https://objects.invalid/other-bucket" },
    { DOTLOCKER_S3_ENDPOINT: "https://objects.invalid/other-bucket/.." },
    { DOTLOCKER_S3_ENDPOINT: "http://objects.invalid" },
    { DOTLOCKER_S3_ENDPOINT: "https://user:pass@objects.invalid" },
    { PGPORT: "5432" },
    { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    { DOTLOCKER_TENANCY_MODE: "shadow" },
  ])
    assert.throws(() => check(overrides));
});

test("database name, login, single host and transport are pinned for each development role", () => {
  const url = env.DOTLOCKER_DATABASE_URL;
  const owner = url.replace("dev_api", "dev_owner");
  assertDevelopmentDatabase(owner, "dotlocker_dev_owner");
  assert.throws(() => assertDevelopmentDatabase(url, "dotlocker_dev_owner"));
  for (const value of [
    owner,
    url.replace("dev_api", "preview"),
    url.replace("/dotlocker_dev?", "/pluto_prod?"),
    url.replace(":fixture", ""),
    url.replace("db.invalid", "db.invalid,other.invalid"),
    url.replace("verify-full", "disable"),
    url + "&options=-csearch_path%3Dother",
  ])
    assert.throws(() => check({ DOTLOCKER_DATABASE_URL: value }));
});
