import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const prefix = "acme/portal/dev";
function versionFor(content, parentHash = null) {
  const sha256 = sha(content);
  const treeHash = sha(`.env\0${sha256}\0${content.length}\n`);
  const hash = sha(`runtime-version-v2\0${prefix}\0${treeHash}\0${parentHash ?? ""}`);
  return {
    org: "acme",
    repo: "portal",
    runtime: "dev",
    hash,
    shortHash: hash.slice(0, 12),
    treeHash,
    parentHash,
    createdAt: 1,
    createdBy: null,
    files: [{ path: ".env", size: content.length, sha256 }],
  };
}
const first = versionFor("one"),
  next = versionFor("two", first.hash);
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "dotlocker-stdio-"));
  const token = randomUUID();
  const marker = randomUUID();
  const requests = [];
  const api = createServer((req, res) => {
    const allowed = req.headers.authorization === `Bearer ${token}`;
    requests.push([req.method, req.url, allowed]);
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/health") {
      res.end(JSON.stringify({ ok: true, version: marker, releaseSnapshot: marker }));
    } else if (allowed && req.url === `/v1/runtimes/${prefix}/head`) {
      res.end(JSON.stringify({ version: { ...next, createdBy: marker } }));
    } else if (allowed && req.url === `/v1/runtimes/${prefix}/versions`) {
      const prepared = {
        org: "acme",
        repo: "portal",
        runtime: "dev",
        version: next.hash,
        sha256: next.files[0].sha256,
        revision: "a".repeat(40),
        candidate: "candidate-2",
        preparedAt: Date.now() - 500,
      };
      const running = {
        ...prepared,
        version: first.hash,
        sha256: first.files[0].sha256,
        candidate: "candidate-1",
        loadedAt: Date.now() - 200,
        observedAt: Date.now() - 100,
      };
      res.end(
        JSON.stringify({
          versions: [{ ...next, createdBy: marker }, first],
          protected: true,
          evidence: { prepared, running },
          detail: marker,
        }),
      );
    } else if (allowed && req.url === "/v1/runtimes/acme/portal/other/versions") {
      res.end(JSON.stringify({ versions: [first] }));
    } else if (allowed && req.url === "/v1/runtimes/acme/portal/malformed/versions") {
      res.end(
        JSON.stringify({ versions: [{ ...first, runtime: "malformed", createdBy: marker }] }),
      );
    } else if (allowed && req.url === "/v1/resolve/acme/portal/dev") {
      res.end(JSON.stringify({ files: ["acme/portal/dev/file.txt"], contents: marker }));
    } else if (allowed && req.url === "/v1/resolve/acme/portal/malformed") {
      res.end(
        JSON.stringify({ files: [{ path: "acme/portal/malformed/file.txt", value: marker }] }),
      );
    } else if (allowed && req.url === "/v1/resolve/acme/portal/other") {
      res.end(JSON.stringify({ files: ["beta/portal/dev/file.txt"] }));
    } else {
      res.statusCode = 403;
      res.end(JSON.stringify({ error: "PLUTO_FORBIDDEN", detail: marker }));
    }
  });
  const client = new Client({ name: "dotlocker-fixture", version: "1.0.0" });
  let stderr = "";
  t.after(async () => {
    await client.close();
    api.closeAllConnections();
    await new Promise((resolve) => api.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    assert.ok(!stderr.includes(marker) && !stderr.includes(token), "sensitive diagnostic");
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const server = `http://127.0.0.1:${api.address().port}`;
  const config = { server, org: "acme", repo: "portal", runtime: "dev" };
  writeFileSync(join(dir, "dotlocker.config.json"), JSON.stringify(config));
  writeFileSync(join(dir, "alternate.json"), JSON.stringify({ ...config, repo: "other" }));
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages: []\n");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, "../dist/index.js")],
    cwd: dir,
    env: { HOME: dir, DOTLOCKER_TOKEN: token },
    stderr: "pipe",
  });
  transport.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  await client.connect(transport);
  return {
    client,
    requests,
    dir,
    call: async (name, args = {}) => {
      const reply = await client.callTool({ name, arguments: args });
      assert.ok(
        ![token, marker].some((value) => JSON.stringify(reply).includes(value)),
        "sensitive response",
      );
      return reply;
    },
  };
}

test(
  "stdio handshake, legacy names, local status and metadata-only scoped resolution",
  { timeout: 15000 },
  async (t) => {
    const { client, requests, dir, call } = await fixture(t);
    assert.equal(client.getServerVersion().name, "pluto-mcp");
    const tools = (await client.listTools()).tools.map(({ name }) => name);
    for (const name of ["pluto_status", "pluto_runtime_files"]) assert.ok(tools.includes(name));
    assert.ok(
      tools.every((name) => !/push|pull|write|delete|deploy|grant|restore|token/.test(name)),
    );
    const status = await call("pluto_status", { cwd: dir, config: "dotlocker.config.json" });
    assert.equal(JSON.parse(status.content[0].text).org, "acme");
    assert.equal(requests.length, 0);
    const response = await call("pluto_runtime_files");
    assert.deepEqual(JSON.parse(response.content[0].text), {
      org: "acme",
      repo: "portal",
      runtime: "dev",
      files: ["acme/portal/dev/file.txt"],
    });
    assert.deepEqual(requests, [["GET", "/v1/resolve/acme/portal/dev", true]]);
  },
);

test(
  "read-only diagnostics, authorized health, comparison, history and drift share the SDK projection",
  { timeout: 15000 },
  async (t) => {
    const { call, requests } = await fixture(t);
    const read = async (name, args = {}) => {
      const response = await call(name, args);
      assert.ok(!response.isError, name);
      return JSON.parse(response.content[0].text);
    };
    const doctor = await read("pluto_doctor");
    assert.equal(doctor.namespace, prefix);
    assert.deepEqual(doctor.missingBindings, []);
    assert.ok(!("target" in doctor));
    assert.equal(requests.length, 0);
    const health = await read("pluto_health");
    assert.equal(health.head, next.hash);
    assert.equal(health.healthy, true);
    const history = await read("pluto_history");
    assert.deepEqual(
      history.versions.map((v) => v.hash),
      [next.hash, first.hash],
    );
    assert.ok(history.versions.every((v) => !("createdBy" in v) && !("files" in v)));
    const diff = await read("pluto_diff", { from: first.shortHash, to: next.hash });
    assert.deepEqual(diff.changed, [".env"]);
    assert.equal(diff.from, first.hash);
    const drift = await read("pluto_drift");
    assert.equal(drift.state, "drifted");
    assert.equal(drift.latest, next.hash);
    assert.equal(drift.prepared.version, next.hash);
    assert.equal(drift.running.version, first.hash);
    assert.equal(drift.protected, true);
    assert.ok(
      requests.every(
        ([method, path, auth]) =>
          method === "GET" &&
          (path === "/v1/health"
            ? !auth
            : auth && ["versions", "head"].includes(path.split("/").at(-1))),
      ),
    );
  },
);

test(
  "new tools refuse denial, config substitution, bad history and unknown version references",
  { timeout: 15000 },
  async (t) => {
    const { call, requests } = await fixture(t);
    for (const name of ["pluto_history", "pluto_health", "pluto_drift", "pluto_diff"]) {
      const args = name === "pluto_diff" ? { from: first.hash, to: next.hash } : {};
      for (const runtime of ["prod", "other", "malformed"])
        assert.equal((await call(name, { ...args, runtime })).isError, true);
    }
    assert.equal(
      (await call("pluto_diff", { from: "f".repeat(64), to: first.hash })).isError,
      true,
    );
    const count = requests.length;
    assert.equal((await call("pluto_doctor", { config: "alternate.json" })).isError, true);
    assert.equal(requests.length, count);
  },
);

test(
  "stdio redacts errors and rejects cross-namespace results, payloads and config substitution",
  { timeout: 15000 },
  async (t) => {
    const { requests, call } = await fixture(t);
    for (const runtime of ["prod", "other", "malformed"]) {
      assert.equal((await call("pluto_runtime_files", { runtime })).isError, true);
    }
    assert.equal((await call("pluto_runtime_files", { config: "alternate.json" })).isError, true);
    assert.equal(requests.length, 3);
  },
);
