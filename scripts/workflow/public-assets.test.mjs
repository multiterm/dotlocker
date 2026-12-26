import assert from "node:assert/strict";
import test from "node:test";
import { assertPublicAsset } from "../../quality/public-assets.mjs";

test("the key detector is safe to ship, but PEM headers, credentials and server imports fail without logging bytes", () => {
  assertPublicAsset("guard.js", String.raw`/-----BEGIN [^\r\n]*PRIVATE KEY-----/i`);
  for (const value of [
    "-----BEGIN PRIVATE KEY-----",
    "-----BEGIN EC PRIVATE KEY-----",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "-----BEGIN ENCRYPTED PRIVATE KEY-----",
    "ENVX_PRIVATE_KEY_PREVIEW=",
    "TENANCY_APPLICATION_TOKEN",
    "@aws-sdk/client-s3",
    "node:child_process",
    "better-sqlite3",
  ]) {
    assert.throws(
      () => assertPublicAsset("bundle.js", value + " synthetic-canary"),
      (e) =>
        e.message === "private dependency or binding in bundle.js" &&
        !String(e.stack).includes("synthetic-canary"),
    );
  }
});
