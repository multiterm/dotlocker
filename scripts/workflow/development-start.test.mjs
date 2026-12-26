import test from "node:test";
import assert from "node:assert/strict";
import { developmentEnvironment } from "./development-start.mjs";
test("development isolates database, object storage and bootstrap from deployed environments", () => {
  const original = {
    DATABASE_URL: "private",
    DOTLOCKER_DATABASE_URL: "private",
    PLUTO_DATABASE_URL: "private",
    DOTLOCKER_S3_ENDPOINT: "private",
    DOTLOCKER_S3_SECRET_KEY: "private",
    DOTLOCKER_BOOTSTRAP_ARCHIVE_URL: "private",
    PLUTO_BOOTSTRAP_ARCHIVE_URL: "private",
    DOTLOCKER_DATA_DIR: "/data",
    PLUTO_DATA_DIR: "/data",
    KEYNAME_API_URL: "https://core.test",
  };
  const env = developmentEnvironment(original, "/workspace");
  assert.equal(env.DOTLOCKER_DATA_DIR, "/workspace/.sandblocks/development-data");
  assert.equal(env.PLUTO_DATA_DIR, env.DOTLOCKER_DATA_DIR);
  assert.equal(env.KEYNAME_API_URL, original.KEYNAME_API_URL);
  assert.equal(env.DOTLOCKER_TENANCY_MODE, "enforce");
  assert.equal(JSON.stringify(env).includes("private"), false);
  assert.equal(original.DATABASE_URL, "private");
});
