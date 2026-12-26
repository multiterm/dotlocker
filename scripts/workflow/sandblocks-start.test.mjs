import assert from "node:assert/strict";
import test from "node:test";
import { managedDataDirectory } from "./sandblocks-start.mjs";

const bindings = {
  DOTLOCKER_DATA_DIR: "/isolated/storage",
  DOTLOCKER_DATABASE_URL: "postgres://stub.invalid/fixture",
  DOTLOCKER_S3_ENDPOINT: "https://stub.invalid",
  DOTLOCKER_S3_BUCKET: "fixture",
  DOTLOCKER_S3_ACCESS_KEY: "synthetic",
  DOTLOCKER_S3_SECRET_KEY: "synthetic",
};

test("managed service requires all dedicated storage bindings before any side effects", () => {
  assert.equal(managedDataDirectory(bindings), bindings.DOTLOCKER_DATA_DIR);
  for (const name of Object.keys(bindings)) {
    const incomplete = { ...bindings, [name]: " ", DATABASE_URL: bindings.DOTLOCKER_DATABASE_URL };
    assert.throws(() => managedDataDirectory(incomplete), /Missing managed storage binding/);
  }
});

test("managed startup rejects archive bootstrap, relative data paths and ambiguous endpoints", () => {
  for (const overrides of [
    { DOTLOCKER_BOOTSTRAP_ARCHIVE_URL: "https://stub.invalid/archive" },
    { PLUTO_BOOTSTRAP_ARCHIVE_URL: "https://stub.invalid/archive" },
    { DOTLOCKER_DATA_DIR: "data" },
    { DOTLOCKER_DATABASE_URL: "file:///fixture" },
    { DOTLOCKER_DATABASE_URL: "postgres:///fixture" },
    { DOTLOCKER_S3_ENDPOINT: "https://stub.invalid/?bad" },
    { DOTLOCKER_TENANCY_MODE: "off" },
    { DOTLOCKER_TENANCY_MODE: "shadow" },
  ]) {
    assert.throws(() => managedDataDirectory({ ...bindings, ...overrides }));
  }
});
