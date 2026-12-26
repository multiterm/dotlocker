import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { treePreimage } from "@dotlocker/shared";
import {
  buildServer,
  createOrg,
  FileStore,
  getRuntimeHead,
  mintToken,
  openDb,
} from "../src/index.js";
import { checkHead, prepareCommit } from "../src/runtime-versions.js";
import { releasePolicy } from "../src/release-policy.js";

const scope = { org: "acme", repo: "api", runtime: "preview" };
const prefix = "acme/api/preview";
const url = `/v1/runtimes/${prefix}/versions`;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const body = `EXAMPLE=encrypted:${"a".repeat(128)}`;
const files = [{ path: ".env", size: body.length, sha256: digest(body) }];
const publication = { files, expectedParentHash: null, source: "draft" as const };
let db: ReturnType<typeof openDb>;
let app: Awaited<ReturnType<typeof buildServer>> | undefined;
let root: string;
let publisher: ReturnType<typeof mintToken>;
let reader: ReturnType<typeof mintToken>;
function key(path: string) {
  return mintToken(db, {
    org: scope.org,
    scopes: [
      { path, access: "read" },
      { path, access: "write" },
    ],
  });
}
const headers = (key = publisher) => ({ authorization: `Bearer ${key.plaintext}` });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "release-policy-"));
  db = openDb(":memory:");
  createOrg(db, scope.org);
  publisher = key(`${prefix}/**`);
  reader = key(`${prefix}/.env`);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await app?.close();
  app = undefined;
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});
async function start(
  evidence = vi.fn(async (_scope: typeof scope, _signal: AbortSignal): Promise<unknown> => null),
) {
  app = await buildServer({
    db,
    store: new FileStore({ root }),
    managedRuntimes: [prefix],
    releaseEvidence: evidence,
  });
  expect(
    (
      await app.inject({
        method: "PUT",
        url: `/v1/files/${prefix}/.env`,
        headers: { ...headers(), "content-type": "application/octet-stream" },
        payload: Buffer.from(body),
      })
    ).statusCode,
  ).toBe(204);
  return app;
}
function policy(approvals: unknown[]) {
  vi.stubEnv("DOTLOCKER_RELEASE_POLICY", JSON.stringify([{ ...scope, approvals }]));
}
const approval = () => ({
  publisher: { kind: "local-token", id: publisher.record.id },
  expiresAt: Date.now() + 60000,
  treeHash: digest(treePreimage(files)),
  source: "draft",
  expectedParentHash: null,
});

it("requires an operator-approved publisher, source, exact manifest, parent and unexpired window", async () => {
  policy([approval()]);
  const server = await start();
  const post = (payload: object, k = publisher) =>
    server.inject({ method: "POST", url, headers: headers(k), payload });
  expect((await post(publication, key(`${prefix}/**`))).statusCode).toBe(403);
  expect((await post({ ...publication, source: "upload" })).statusCode).toBe(403);
  expect(
    (await post({ ...publication, files: [{ ...files[0], sha256: digest("other") }] })).statusCode,
  ).toBe(403);
  expect((await post({ ...publication, approved: true })).statusCode).toBe(400);
  expect(getRuntimeHead(db, scope.org, scope.repo, scope.runtime)).toBeNull();
  const created = await post(publication);
  expect(created.statusCode).toBe(201);
  expect((await post(publication)).statusCode).toBe(409);
  const hash = created.json().version.hash;
  expect(
    (
      await post({
        ...publication,
        expectedParentHash: hash,
        source: "restore",
        restoredFrom: hash,
      })
    ).statusCode,
  ).toBe(403);
  const history = (await server.inject({ url, headers: headers() })).json();
  expect(history.protected).toBe(true);
  expect(JSON.stringify(history)).not.toContain(publisher.record.id);
  expect(history.versions).toHaveLength(1);
});
it("binds protected restore approvals to the exact prior version, not only a matching tree", async () => {
  const first = prepareCommit({ ...scope, ...publication, createdBy: null }).versionHash;
  const second = prepareCommit({
    ...scope,
    files: [],
    expectedParentHash: first,
    createdBy: null,
  }).versionHash;
  policy([{ ...approval(), source: "restore", expectedParentHash: second, restoredFrom: first }]);
  const authorize = releasePolicy().authorize;
  const restore = {
    ...publication,
    source: "restore" as const,
    expectedParentHash: second,
    restoredFrom: first,
  };
  expect(authorize(scope, publisher.record, restore)).toBeGreaterThan(Date.now());
  expect(() =>
    authorize(scope, publisher.record, { ...restore, restoredFrom: digest("other") }),
  ).toThrow();
  expect(() =>
    authorize(scope, publisher.record, { ...restore, expectedParentHash: null }),
  ).toThrow();
});

it("denies expired approvals and rechecks expiry after acquiring the database lock", async () => {
  policy([{ ...approval(), expiresAt: Date.now() - 1 }]);
  const server = await start();
  expect(
    (await server.inject({ method: "POST", url, headers: headers(), payload: publication }))
      .statusCode,
  ).toBe(403);
  expect(() =>
    checkHead(
      { ...scope, ...publication, createdBy: null, approvalExpiresAt: Date.now() - 1 },
      null,
    ),
  ).toThrow();
});
it("rolls the head and audit back together if approval expires during outbox work", async () => {
  const rule = approval();
  policy([rule]);
  const server = await start();
  db.function("expire_approval", () => {
    vi.spyOn(Date, "now").mockReturnValue(rule.expiresAt);
    return 1;
  });
  db.exec(
    "CREATE TRIGGER expire AFTER INSERT ON audit WHEN NEW.action='version' BEGIN SELECT expire_approval(); END",
  );
  const response = await server.inject({
    method: "POST",
    url,
    headers: headers(),
    payload: publication,
  });
  expect(response.statusCode).toBe(403);
  expect(getRuntimeHead(db, scope.org, scope.repo, scope.runtime)).toBeNull();
  expect(db.prepare("SELECT count(*) FROM audit WHERE action='version'").pluck().get()).toBe(0);
});
it("stops manual projection repair after a deadline without a storage write", async () => {
  const server = await start();
  const first = await server.inject({
    method: "POST",
    url,
    headers: headers(),
    payload: publication,
  });
  const expiresAt = Date.now() + 60_000;
  const repair = mintToken(db, {
    org: scope.org,
    expiresAt,
    scopes: [{ path: `${prefix}/**`, access: "write" }],
  });
  const read = FileStore.prototype.readBlob;
  vi.spyOn(FileStore.prototype, "readBlob").mockImplementationOnce(function (this: FileStore, id) {
    const bytes = read.call(this, id);
    vi.spyOn(Date, "now").mockReturnValue(expiresAt);
    return bytes;
  });
  const write = vi.spyOn(FileStore.prototype, "write");
  const response = await server.inject({
    method: "POST",
    url: `/v1/runtimes/${prefix}/projection`,
    headers: headers(repair),
    payload: { hash: first.json().version.hash },
  });
  expect(response.statusCode).toBe(401);
  expect(write).not.toHaveBeenCalled();
});
it("refuses malformed protected policy rather than starting unprotected", async () => {
  policy([{ ...approval(), source: "restore" }]);
  await expect(start()).rejects.toMatchObject({ code: "PLUTO_CONFIG_INVALID" });
});
it("looks up evidence only after complete history access and never trusts configuration, unrelated namespaces or arbitrary data", async () => {
  let result: unknown;
  const evidence = vi.fn(async (_scope: typeof scope, _signal: AbortSignal) => result);
  const server = await start(evidence);
  const response = await server.inject({
    method: "POST",
    url,
    headers: headers(),
    payload: publication,
  });
  const version = response.json().version.hash;
  const prepared = {
    ...scope,
    version,
    sha256: files[0].sha256,
    revision: "a".repeat(40),
    candidate: "fixture-1",
    preparedAt: Date.now(),
  };
  const running = { ...prepared, loadedAt: Date.now(), observedAt: Date.now() };
  result = { prepared, running };
  const history = async () => (await server.inject({ url, headers: headers() })).json();
  expect((await server.inject({ url, headers: headers(reader) })).statusCode).toBe(403);
  expect(evidence).not.toHaveBeenCalled();
  expect((await history()).evidence).toEqual({ prepared, running });
  expect(evidence.mock.calls[0][0]).toEqual(scope);
  for (const bad of [
    { ...running, org: "other" },
    { ...running, sha256: digest("other") },
    { ...running, secret: "fixture" },
    { ok: true, releaseSnapshot: version },
  ]) {
    result = { prepared, running: bad };
    expect((await history()).evidence).toEqual({ prepared, running: null });
  }
  evidence.mockRejectedValueOnce(new Error("private upstream detail"));
  expect((await history()).evidence).toEqual({ prepared: null, running: null });
});
