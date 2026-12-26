import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildServer,
  createOrg,
  createWebhook,
  FileStore,
  mintToken,
  openDb,
} from "../src/index.js";
import { commitRuntimeVersion } from "../src/runtime-versions.js";
import { SqliteMetadataStore } from "../src/metadata-store.js";

const scope = { org: "acme", repo: "portal", runtime: "preview" };
const prefix = "acme/portal/preview";
const file = (value: string, path = "config.txt") => ({
  path,
  sha256: createHash("sha256").update(value).digest("hex"),
  size: Buffer.byteLength(value),
});

it("publishes identical first trees to two runtimes without colliding", () => {
  const db = openDb(":memory:");
  try {
    createOrg(db, "acme");
    const input = { ...scope, createdBy: null, files: [file("v1")], expectedParentHash: null };
    const dev = commitRuntimeVersion(db, { ...input, runtime: "dev" });
    const preview = commitRuntimeVersion(db, input);
    expect(preview.version.hash).not.toEqual(dev.version.hash);
    expect(preview.version.treeHash).toEqual(dev.version.treeHash);
  } finally {
    db.close();
  }
});

describe("runtime REST boundary", () => {
  let root: string;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let auth: { authorization: string };
  let store: FileStore;
  let db: ReturnType<typeof openDb>;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "snapshot-test-"));
    db = openDb(":memory:");
    createOrg(db, "acme");
    store = new FileStore({ root });
    app = await buildServer({ db, store });
    const token = mintToken(db, {
      org: "acme",
      scopes: [
        { path: "acme/portal/**", access: "read" },
        { path: "acme/portal/**", access: "write" },
      ],
    });
    auth = { authorization: `Bearer ${token.plaintext}` };
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    if (db.open) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const put = (url: string, body: string) =>
    app.inject({
      method: "PUT",
      url,
      headers: { ...auth, "content-type": "application/octet-stream" },
      payload: Buffer.from(body),
    });
  const get = (url: string) => app.inject({ method: "GET", url, headers: auth });
  const publish = (payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: `/v1/runtimes/${prefix}/versions`,
      headers: auth,
      payload,
    });
  async function stage(value: string) {
    const entry = file(value);
    expect((await put(`/v1/runtimes/${prefix}/objects/${entry.sha256}`, value)).statusCode).toBe(
      204,
    );
    return entry;
  }
  it("rolls back publication and share changes on a failed outbox insert before exposing new state", async () => {
    const path = `${prefix}/asset.txt`;
    expect((await put(`/v1/files/${path}`, "asset")).statusCode).toBe(204);
    const share = (method: "POST" | "DELETE") =>
      app.inject({ method, url: "/v1/public-files", headers: auth, payload: { path } });
    const original = (await share("POST")).json().id;
    expect(original).toBeTruthy();
    createWebhook(db, {
      org: scope.org,
      name: "events",
      url: "https://example.test/hook",
      events: ["*"],
    });
    db.exec(
      `CREATE TRIGGER interrupt BEFORE INSERT ON webhook_deliveries BEGIN SELECT RAISE(ABORT, 'unavailable'); END`,
    );
    expect((await put(`/v1/files/${path}`, "changed")).statusCode).toBe(500);
    expect(
      (await app.inject({ method: "DELETE", url: `/v1/files/${path}`, headers: auth })).statusCode,
    ).toBe(500);
    expect(
      db.prepare("SELECT sha256 FROM file_records WHERE deleted_at IS NULL").pluck().get(),
    ).toBe(file("asset").sha256);
    expect((await share("POST")).statusCode).toBe(500);
    expect(db.prepare("SELECT id FROM public_files").pluck().get()).toBe(original);
    expect((await share("DELETE")).statusCode).toBe(500);
    expect(db.prepare("SELECT id FROM public_files").pluck().get()).toBe(original);
    const payload = {
      files: [file("asset", "asset.txt")],
      source: "draft",
      expectedParentHash: null,
    };
    expect((await publish(payload)).statusCode).toBe(500);
    expect(db.prepare("SELECT count(*) FROM runtime_versions").pluck().get()).toBe(0);
    expect(db.prepare("SELECT id FROM public_files").pluck().get()).toBe(original);
    db.exec("DROP TRIGGER interrupt");
    expect((await publish(payload)).statusCode).toBe(201);
    expect(db.prepare("SELECT event FROM webhook_deliveries").pluck().all()).toEqual(["version"]);
    expect(db.prepare("SELECT count(*) FROM public_files").pluck().get()).toBe(0);
  });
  it("keeps default metadata and downloads published; explicitly selects edited drafts", async () => {
    const entry = await stage("v1");
    expect((await publish({ files: [entry], expectedParentHash: null })).statusCode).toBe(201);
    const path = `/v1/files/${prefix}/${entry.path}`;
    expect((await put(path, "draft-v2")).statusCode).toBe(204);
    expect((await get(path)).body).toBe("v1");
    expect((await get(`/v1/files-meta/${prefix}`)).json().files[0]).toMatchObject({
      size: 2,
      sha256: entry.sha256,
    });
    expect((await get(`${path}?view=draft`)).body).toBe("draft-v2");
    expect((await get(`/v1/files-meta/${prefix}?view=draft`)).json().files[0].size).toBe(8);
  });
  it("projects only contract metadata from the selected file namespace", async () => {
    const url = `/v1/files-meta/${prefix}?view=draft`;
    const record = {
      ...scope,
      path: `${prefix}/config.txt`,
      relPath: "config.txt",
      size: 3,
      sha256: file("one").sha256,
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
      uploadedBy: null,
      internalNote: "never-on-wire",
    };
    const list = vi.spyOn(SqliteMetadataStore.prototype, "listFiles");
    list.mockResolvedValueOnce([record]);
    const result = await get(url);
    expect(result.statusCode).toBe(200);
    expect(result.body).not.toContain("never-on-wire");
    expect(result.json().files[0].path).toBe(record.path);
    for (const invalid of [
      { ...record, runtime: "dev", path: "acme/portal/dev/config.txt" },
      { ...record, sha256: "not-a-digest" },
    ]) {
      list.mockResolvedValueOnce([invalid]);
      const denied = await get(url);
      expect(denied.statusCode).toBe(409);
      expect(denied.body).not.toContain("never-on-wire");
      expect(denied.json().files).toBeUndefined();
    }
  });
  it("accepts one initial writer and returns a structured stale-parent conflict", async () => {
    const files = await Promise.all([stage("one"), stage("two")]);
    expect((await publish({ files: [files[0]] })).statusCode).toBe(400);
    const attempts = await Promise.all(
      files.map((entry) => publish({ files: [entry], expectedParentHash: null })),
    );
    expect(attempts.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const { version } = attempts.find((r) => r.statusCode === 201)!.json();
    expect(attempts.find((r) => r.statusCode === 409)!.json()).toMatchObject({
      error: "PLUTO_CONFLICT",
      expectedParentHash: null,
      currentHash: version.hash,
    });
    expect(
      (await publish({ files: version.files, expectedParentHash: version.hash })).json(),
    ).toMatchObject({ created: false, version: { hash: version.hash } });
    expect((await get(`/v1/runtimes/${prefix}/versions`)).json().versions).toHaveLength(1);
  });
  it("does not confer blob rights across namespaces, credentials or narrow scopes", async () => {
    const entry = await stage("one");
    const payload = { files: [entry], expectedParentHash: null };
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/v1/runtimes/acme/portal/dev/versions",
          headers: auth,
          payload,
        })
      ).statusCode,
    ).toBe(403);
    for (const path of [`${prefix}/**`, `${prefix}/_`]) {
      const token = mintToken(db, {
        org: scope.org,
        scopes: [
          { path, access: "write" },
          { path, access: "read" },
        ],
      });
      const headers = { authorization: `Bearer ${token.plaintext}` };
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/v1/runtimes/${prefix}/versions`,
            headers,
            payload,
          })
        ).statusCode,
      ).toBe(403);
      if (path.endsWith("_"))
        expect(
          (await app.inject({ method: "GET", url: `/v1/runtimes/${prefix}/head`, headers }))
            .statusCode,
        ).toBe(403);
    }
    db.prepare("UPDATE runtime_uploads SET expires_at=0").run();
    expect((await publish(payload)).statusCode).toBe(403);
  });
  it("rejects path aliases before committing", async () => {
    const entry = await stage("one");
    for (const path of [
      "../bad",
      "/absolute",
      "a\\b",
      "CONFIG.txt",
      "config.txt/child",
      ".worktrees/x",
      "a\u0000b",
    ]) {
      expect(
        (await publish({ expectedParentHash: null, files: [entry, { ...entry, path }] }))
          .statusCode,
      ).toBe(400);
    }
    expect((await get(`/v1/runtimes/${prefix}/head`)).json().version).toBeNull();
  });
  it("checks byte identity before committing", async () => {
    const entry = await stage("one");
    expect(
      (await publish({ files: [{ ...entry, size: 4 }], expectedParentHash: null })).statusCode,
    ).toBe(409);
    vi.spyOn(store, "readBlob").mockReturnValueOnce(Buffer.from("bad"));
    expect((await publish({ files: [entry], expectedParentHash: null })).statusCode).toBe(409);
    expect((await get(`/v1/runtimes/${prefix}/head`)).json().version).toBeNull();
  });
  it("rejects a stale edit, duplicate create, delete and replacement of an unreviewed draft", async () => {
    const url = `/v1/files/${prefix}/config.txt?view=draft`;
    const edit = (condition: Record<string, string>, body: string) =>
      app.inject({
        method: "PUT",
        url,
        headers: { ...auth, ...condition, "content-type": "application/octet-stream" },
        payload: Buffer.from(body),
      });
    const create = { "if-none-match": "*" };
    expect((await edit(create, "one")).statusCode).toBe(204);
    expect((await edit(create, "two")).statusCode).toBe(409);
    const match = { "if-match": `"${file("one").sha256}"` };
    expect((await edit(match, "two")).statusCode).toBe(204);
    expect((await edit(match, "three")).statusCode).toBe(409);
    expect(
      (await app.inject({ method: "DELETE", url, headers: { ...auth, ...match } })).statusCode,
    ).toBe(409);
    expect(
      (await publish({ source: "upload", files: [await stage("three")], expectedParentHash: null }))
        .statusCode,
    ).toBe(409);
    expect((await get(url)).body).toBe("two");
    expect((await put(url.replace("draft", "published"), "three")).statusCode).toBe(400);
  });
  it("protects reviewed drafts and keeps draft deletions separate", async () => {
    const entry = await stage("one");
    const first = (await publish({ files: [entry], expectedParentHash: null })).json().version;
    const path = `/v1/files/${prefix}/${entry.path}`;
    await put(path, "two");
    const reviewed = { files: [file("two")], source: "draft", expectedParentHash: first.hash };
    await put(path, "three");
    expect((await publish(reviewed)).statusCode).toBe(409);
    expect((await app.inject({ method: "DELETE", url: path, headers: auth })).statusCode).toBe(204);
    expect((await get(path + "?view=draft")).statusCode).toBe(404);
    expect((await get(path)).body).toBe("one");
    expect((await get(`/v1/resolve/${prefix}?view=draft`)).json().files).toEqual([]);
  });
  it("pins old reads and appends a restore after publishing a deletion", async () => {
    const entry = await stage("one");
    const first = (await publish({ files: [entry], expectedParentHash: null })).json().version;
    const path = `/v1/files/${prefix}/${entry.path}`;
    expect((await app.inject({ method: "DELETE", url: path, headers: auth })).statusCode).toBe(204);
    const second = (
      await publish({ expectedParentHash: first.hash, source: "draft", files: [] })
    ).json().version;
    expect((await get(path)).statusCode).toBe(404);
    expect((await get(`${path}?version=${first.hash}`)).body).toBe("one");
    expect(
      (await get(`/v1/files-meta/${prefix}?version=${first.hash}`)).json().files[0].sha256,
    ).toBe(entry.sha256);
    expect((await get(`/v1/resolve/${prefix}?version=${first.hash}`)).json().files).toEqual([
      `${prefix}/config.txt`,
    ]);
    expect(
      (await get(`/v1/files/acme/portal/dev/config.txt?version=${first.hash}`)).statusCode,
    ).toBe(404);
    const restored = (
      await publish({
        source: "restore",
        restoredFrom: first.hash,
        files: first.files,
        expectedParentHash: second.hash,
      })
    ).json().version;
    expect(restored.hash).not.toBe(first.hash);
    expect(restored.parentHash).toBe(second.hash);
    const history = (await get(`/v1/runtimes/${prefix}/versions`)).json().versions;
    expect(history).toHaveLength(3);
    expect(history[0].restoredFrom).toBe(first.hash);
  });
  it("retains authorized empty runtimes in inventory and marks published files with their exact revision", async () => {
    const entry = await stage("one");
    const first = (await publish({ files: [entry], expectedParentHash: null })).json().version;
    expect((await get(`/v1/files-meta/${prefix}?view=published`)).json().files[0]).toMatchObject({
      versionHash: first.hash,
      shareable: false,
    });
    expect((await publish({ files: [], expectedParentHash: first.hash })).statusCode).toBe(201);
    expect((await get("/v1/runtimes/acme")).json().runtimes).toEqual([
      { ...scope, managed: false },
    ]);
    expect((await get("/v1/runtimes/other")).statusCode).toBe(403);
    expect((await get(`/v1/runtimes/${prefix}/write-policy`)).json()).toMatchObject({
      managed: false,
    });
    expect((await get(`/v1/runtimes/acme/other/dev/write-policy`)).statusCode).toBe(403);
  });
  it("rejects concurrent conditional edits and a restore over a dirty draft", async () => {
    const first = (await publish({ files: [await stage("one")], expectedParentHash: null })).json()
      .version;
    const second = (
      await publish({ files: [await stage("two")], expectedParentHash: first.hash })
    ).json().version;
    const url = `/v1/files/${prefix}/config.txt?view=draft`;
    const attempts = await Promise.all(
      ["edited", "concurrent"].map((body) =>
        app.inject({
          method: "PUT",
          url,
          headers: {
            ...auth,
            "content-type": "application/octet-stream",
            "if-match": `"${file("two").sha256}"`,
          },
          payload: Buffer.from(body),
        }),
      ),
    );
    expect(attempts.map((r) => r.statusCode).sort()).toEqual([204, 409]);
    expect(
      (
        await publish({
          source: "restore",
          restoredFrom: first.hash,
          files: first.files,
          expectedParentHash: second.hash,
        })
      ).statusCode,
    ).toBe(409);
    expect((await get(`/v1/runtimes/${prefix}/head`)).json().version.hash).toBe(second.hash);
  });
  it("does not resurrect a tombstone during legacy resolution after a failed cache delete", async () => {
    const cached = `${prefix}/removed`;
    const legacy = `${prefix}/legacy`;
    const url = `/v1/files/${cached}`;
    expect((await put(url, "one")).statusCode).toBe(204);
    store.write(legacy, Buffer.from("two"));
    vi.spyOn(store, "delete").mockImplementationOnce(() => {
      throw new Error("cache unavailable");
    });
    expect((await app.inject({ method: "DELETE", url, headers: auth })).statusCode).toBe(500);
    expect(store.exists(cached)).toBe(true);
    expect((await get(url)).statusCode).toBe(404);
    expect((await get(`/v1/files/${legacy}`)).body).toBe("two");
    for (const path of [prefix, "acme/portal"]) {
      expect((await get(`/v1/resolve/${path}`)).json().files).toEqual([legacy]);
    }
  });
  it.each(["PUT", "DELETE"] as const)(
    "checks the deadline again before a post-transaction draft cache %s",
    async (method) => {
      const expiresAt = Date.now() + 60_000;
      const key = mintToken(db, {
        org: scope.org,
        expiresAt,
        scopes: [{ path: `${prefix}/**`, access: "write" }],
      });
      const url = `/v1/files/${prefix}/asset.txt`;
      expect((await put(url, "before")).statusCode).toBe(204);
      const write = vi.spyOn(store, "write");
      const remove = vi.spyOn(store, "delete");
      vi.spyOn(SqliteMetadataStore.prototype, "hasHead").mockImplementationOnce(async () => {
        vi.spyOn(Date, "now").mockReturnValue(expiresAt);
        return false;
      });
      const response = await app.inject({
        method,
        url,
        headers: {
          authorization: `Bearer ${key.plaintext}`,
          "content-type": "application/octet-stream",
        },
        ...(method === "PUT" ? { payload: Buffer.from("after") } : {}),
      });
      expect(write).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(response.statusCode).toBe(401);
      // The metadata transaction was already authoritative before the deadline.
      const current = await get(url);
      if (method === "PUT") expect(current.body).toBe("after");
      else expect(current.statusCode).toBe(404);
    },
  );
  it("projects file-to-directory changes and their restore without losing history", async () => {
    const top = await stage("one");
    const first = (await publish({ files: [top], expectedParentHash: null })).json();
    const nested = { ...(await stage("two")), path: `${top.path}/child/leaf` };
    const second = (
      await publish({ files: [nested], expectedParentHash: first.version.hash })
    ).json();
    expect(second.projection).toBe("ready");
    expect(store.read(`${prefix}/${nested.path}`).toString()).toBe("two");
    const restored = (
      await publish({
        source: "restore",
        restoredFrom: first.version.hash,
        files: [top],
        expectedParentHash: second.version.hash,
      })
    ).json();
    expect(restored.projection).toBe("ready");
    expect(store.read(`${prefix}/${top.path}`).toString()).toBe("one");
    expect(
      (await get(`/v1/files/${prefix}/${nested.path}?version=${second.version.hash}`)).body,
    ).toBe("two");
  });
  it("does not let a malformed projection listing delete a neighboring runtime", async () => {
    const other = "acme/portal/prod/unrelated";
    store.write(other, Buffer.from("untouched"));
    vi.spyOn(store, "list").mockReturnValueOnce([other]);
    const result = await publish({ files: [await stage("one")], expectedParentHash: null });
    expect(result.statusCode).toBe(201);
    expect(store.exists(other)).toBe(true);
    expect(result.json().projection).toBe("pending");
  });
  it("repairs the projected path after a post-commit failure without republishing", async () => {
    const entry = await stage("one");
    vi.spyOn(store, "write").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    const response = await publish({ files: [entry], expectedParentHash: null });
    expect(response.statusCode).toBe(201);
    expect(response.json().projection).toBe("pending");
    expect((await get(`/v1/files/${prefix}/config.txt`)).body).toBe("one");
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/runtimes/${prefix}/projection`,
          headers: auth,
          payload: { hash: response.json().version.hash },
        })
      ).statusCode,
    ).toBe(200);
    expect(store.read(`${prefix}/config.txt`).toString()).toBe("one");
    expect((await get(`/v1/runtimes/${prefix}/versions`)).json().versions).toHaveLength(1);
  });
  it("never persists private files, plaintext secrets or untrusted managed objects", async () => {
    const blob = vi.spyOn(store, "writeBlob");
    for (const [name, body] of [
      [".env.keys", "x"],
      [".env", "X=fixture"],
      ["other.txt", "DOTENV_PRIVATE_KEY=fixture"],
      ["db.json", '{"password":"fixture"}'],
      ["bad.pem", "x"],
    ]) {
      expect((await put(`/v1/files/${prefix}/${name}`, body)).statusCode).toBe(400);
      expect(store.exists(`${prefix}/${name}`)).toBe(false);
    }
    const value = "SECRET=fixture";
    expect(
      (await put(`/v1/runtimes/${prefix}/objects/${file(value).sha256}`, value)).statusCode,
    ).toBe(400);
    expect(blob).not.toHaveBeenCalled();
    const entry = await stage("ordinary");
    expect(
      (await publish({ files: [{ ...entry, path: ".env.keys" }], expectedParentHash: null }))
        .statusCode,
    ).toBe(400);
    expect(
      (await publish({ files: [{ ...entry, path: ".env" }], expectedParentHash: null })).statusCode,
    ).toBe(400);
  });
  it("denies even legacy public links and does not expose a replacement draft via an old link", async () => {
    const path = `${prefix}/asset.txt`;
    const share = (path: string) =>
      app.inject({ method: "POST", url: "/v1/public-files", headers: auth, payload: { path } });
    expect((await put(`/v1/files/${path}`, "initial")).statusCode).toBe(204);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/v1/public-files",
          headers: auth,
          payload: { path, sha256: file("stale").sha256 },
        })
      ).statusCode,
    ).toBe(409);
    const published = await share(path);
    expect(published.statusCode).toBe(201);
    const url = published.json().url;
    expect((await app.inject({ url })).body).toBe("initial");
    await put(`/v1/files/${path}`, "replacement");
    expect((await app.inject({ url })).statusCode).toBe(404);
    const envPath = `${prefix}/.env`;
    const body = `X=encrypted:${"A".repeat(132)}`;
    expect((await put(`/v1/files/${envPath}`, body)).statusCode).toBe(204);
    expect((await share(envPath)).statusCode).toBe(403);
    const id = "a".repeat(32);
    db.prepare("INSERT INTO public_files(id,path,org,created_at) VALUES(?,?,?,?)").run(
      id,
      envPath,
      "acme",
      Date.now(),
    );
    expect((await app.inject({ url: `/public/${id}` })).statusCode).toBe(404);
    expect(
      (await get(`/v1/files-meta/${prefix}?view=draft`))
        .json()
        .files.every((x: { publicUrl: string | null }) => !x.publicUrl),
    ).toBe(true);
  });
  it("enforces a server-owned managed namespace even if a writer omits the client profile", async () => {
    await app.close();
    app = await buildServer({ db, store, managedRuntimes: [prefix] });
    expect((await put(`/v1/files/${prefix}/other.txt`, "ordinary")).statusCode).toBe(400);
    expect(
      (await put(`/v1/runtimes/${prefix}/objects/${file("opaque").sha256}`, "opaque")).statusCode,
    ).toBe(400);
    const entry = await stage(`X=encrypted:${"A".repeat(132)}`);
    for (const files of [[], [entry], [{ ...entry, path: ".env" }, entry]])
      expect((await publish({ files, expectedParentHash: null })).statusCode).toBe(400);
    expect(
      (await publish({ files: [{ ...entry, path: ".env" }], expectedParentHash: null })).statusCode,
    ).toBe(201);
  });
  it("reloads the API keys dashboard without making its API anonymous", async () => {
    const page = await app.inject({ method: "GET", url: "/settings/api-keys" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toMatch(/^text\/html/);
    for (const [old, target] of [
      ["/tokens", "/settings/api-keys"],
      ["/audit", "/logs"],
      ["/grants", "/users"],
    ]) {
      expect((await app.inject({ method: "GET", url: old })).headers.location).toBe(target);
      expect((await app.inject({ method: "GET", url: target })).statusCode).toBe(200);
    }
    expect((await app.inject({ method: "GET", url: "/v1/tokens" })).statusCode).toBe(401);
  });
});
