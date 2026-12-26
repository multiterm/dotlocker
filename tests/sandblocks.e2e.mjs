import assert from "node:assert/strict";
import { test } from "node:test";

const origin = URL.parse(process.env.SANDBLOCKS_SERVICE_DOTLOCKER_URL ?? "");
if (
  !origin ||
  !["https:", "http:"].includes(origin.protocol) ||
  origin.username ||
  origin.password ||
  origin.search ||
  origin.hash
)
  throw new Error("Expected a credential-free service URL");

// Deliberately anonymous checks, distinct from the owner-run authenticated
// candidate and process-evidence gate. Never attach a deployment binding here.
async function check(path, status) {
  const response = await fetch(new URL(path, origin), {
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, status);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  return response.json();
}
test("service process is live", async () => {
  assert.equal((await check("/v1/health", 200)).ok, true);
});
test("storage is ready", async () => {
  assert.deepEqual(await check("/v1/ready", 200), { ok: true });
});
test("anonymous requests cannot access a session", async () => {
  assert.equal((await check("/v1/me", 401)).error, "PLUTO_INVALID_TOKEN");
});
