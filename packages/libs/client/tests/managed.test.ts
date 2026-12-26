import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveClient, type ResolvedClient } from "../src/config.js";
import { pullFiles, pushFiles, stageFiles, syncFiles } from "../src/transfer.js";
import { applicationEnvironment } from "../src/cli.js";
import { preparedRuntime } from "../src/activation.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const value = `EXAMPLE=encrypted:${"B".repeat(132)}`;
const scope = { org: "acme", repo: "portal", runtime: "preview" };
const env = {
  SANDBLOCKS_RUNTIME: "preview",
  NODE_ENV: "production",
  DOTLOCKER_TOKEN: "only-for-transport",
};
let root: string, dir: string, r: ResolvedClient;
function manifest(body: string, path = ".env") {
  const sha256 = sha(body),
    size = Buffer.byteLength(body);
  const treeHash = sha(`${path}\0${sha256}\0${size}\n`);
  const hash = sha(`runtime-version-v2\0acme/portal/preview\0${treeHash}\0`);
  return {
    ...scope,
    files: [{ path, sha256, size }],
    treeHash,
    hash,
    shortHash: hash.slice(0, 12),
    parentHash: null,
    createdBy: null,
    createdAt: 1,
  };
}
function serve(version: unknown, body: string) {
  const mock = vi.fn(async (input: URL | string) => {
    const u = new URL(input);
    if (u.pathname.endsWith("/head")) return Response.json({ version });
    if (u.pathname.endsWith("/versions")) return Response.json({ versions: [version] });
    expect(u.searchParams.get("version")).toBe((version as { hash: string }).hash);
    return new Response(body);
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "managed-"));
  dir = join(root, ".locker/preview");
  for (const name of [".locker/preview", ".locker/prod", "config", "packages/api"])
    mkdirSync(join(root, name), { recursive: true });
  writeFileSync(
    join(root, "config/dotlocker.config.json"),
    JSON.stringify({
      org: scope.org,
      repo: scope.repo,
      server: "https://stub.invalid",
      profile: "sandblocks",
      runtimeMap: { production: "prod", preview: "preview" },
      required: ["EXAMPLE"],
    }),
  );
  writeFileSync(join(dir, ".env"), "old");
  writeFileSync(join(root, ".locker/prod/.env"), "sibling");
  r = await resolveClient({ cwd: join(root, "packages/api"), env, flags: {} });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("unplanned fetch");
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});
it("selects one directory, pins a short ref, and keeps a redacted receipt outside it", async () => {
  const version = manifest(value);
  const mock = serve(version, value);
  await pullFiles(r, dir, version.shortHash);
  expect(mock).toHaveBeenCalledTimes(2);
  expect(readdirSync(dir)).toEqual([".env"]);
  expect(readFileSync(join(dir, ".env"), "utf8")).toBe(value);
  expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
  const receipt = readFileSync(join(root, ".locker/.dotlocker-receipts/preview.json"), "utf8");
  expect(JSON.parse(receipt).versions.preview).toBe(version.hash);
  expect(receipt).not.toContain(env.DOTLOCKER_TOKEN);
  expect(receipt).not.toContain(value);
  expect(readFileSync(join(root, ".locker/prod/.env"), "utf8")).toBe("sibling");
});
it("rejects empty, tampered, mis-scoped, plaintext, overriding, missing and extra files before activation", async () => {
  const version = manifest(value);
  for (const [snapshot, bytes] of [
    [null, ""],
    [{ ...version, files: [] }, ""],
    [{ ...version, repo: "other" }, value],
    [{ ...version, treeHash: sha("x") }, value],
    [version, value + "x"],
    [version, value.replace("B", "C")],
    [manifest(value, "../prod/.env"), value],
    [manifest(value, "other"), value],
    ...[
      "EXAMPLE=plaintext",
      value.replace("EXAMPLE", "PATH"),
      value.replace("EXAMPLE", "OTHER"),
      "",
    ].map((payload) => [manifest(payload), payload]),
  ] as [unknown, string][]) {
    serve(snapshot, bytes);
    await expect(syncFiles(r)).rejects.toThrow();
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("old");
  }
  serve(version, value);
  await expect(pullFiles(r, join(root, ".locker/prod"))).rejects.toThrow();
  writeFileSync(join(dir, "extra"), "x");
  await expect(pullFiles(r)).rejects.toThrow(/unexpected/);
  expect(readFileSync(join(dir, ".env"), "utf8")).toBe("old");
});
it("rejects unsafe local input before staging or sending even the first file", async () => {
  const src = join(root, "input");
  mkdirSync(src);
  writeFileSync(join(src, ".env.preview"), value);
  for (const [name, body] of [
    [".env.keys", ""],
    [".env", "X=plain"],
    ["extra.txt", "text"],
    ["a.key", "x"],
  ]) {
    writeFileSync(join(src, name), body);
    expect(() => stageFiles(r, src)).toThrow();
    await expect(pushFiles(r, src, "empty")).rejects.toThrow();
    rmSync(join(src, name));
  }
  symlinkSync(join(dir, ".env"), join(src, "file"));
  await expect(pushFiles(r, src, "empty")).rejects.toThrow(/link/);
  expect(fetch).not.toHaveBeenCalled();
  expect(readFileSync(join(dir, ".env"), "utf8")).toBe("old");
  rmSync(join(src, "file"));
  stageFiles(r, src);
  expect(readFileSync(join(dir, ".env"), "utf8")).toBe(value);
});
it("rejects symlinks to another runtime and never cascades runtime selectors", async () => {
  rmSync(join(dir, ".env"));
  symlinkSync(join(root, ".locker/prod/.env"), join(dir, ".env"));
  serve(manifest(value), value);
  await expect(pullFiles(r)).rejects.toThrow(/link/);
  expect(readFileSync(join(root, ".locker/prod/.env"), "utf8")).toBe("sibling");
  for (const extra of [
    { ENVX_RUNTIME: "prod" },
    { PLUTO_RUNTIME: "prod" },
    { SANDBLOCKS_ENVIRONMENT: "production" },
    { SANDBLOCKS_RUNTIME: undefined },
    { SANDBLOCKS_RUNTIME: "unknown" },
  ])
    await expect(
      resolveClient({ cwd: root, env: { ...env, ...extra }, flags: {} }),
    ).rejects.toThrow();
});
it("forwards only selected execution variables", () => {
  const child = applicationEnvironment(r, {
    ...env,
    PLUTO_TOKEN: "x",
    ENVX_PRIVATE_KEY: "x",
    AWS_SECRET_ACCESS_KEY: "x",
    CUSTOM_BINDING: "x",
    NODE_OPTIONS: "x",
  });
  expect(child).toEqual({
    NODE_ENV: "production",
    DOTLOCKER_RUNTIME: "preview",
    ENVX_RUNTIME: "preview",
    ENVX_ENV: "preview",
    ENVX_DIR: dir,
  });
});
it("refuses a torn preparation, repairs by pinned re-pull and rejects stale evidence", async () => {
  const v = manifest(value);
  serve(v, value);
  await pullFiles(r);
  const record = join(root, ".locker/.dotlocker-receipts/preview.json");
  expect(preparedRuntime(r, v.hash).envx).toMatchObject({
    envFiles: [join(dir, ".env")],
    cascade: false,
    autoDetect: false,
    override: false,
  });
  expect(() => preparedRuntime(r, sha("different"))).toThrow();
  writeFileSync(join(dir, ".env"), value.replaceAll("B", "C"));
  expect(() => preparedRuntime(r, v.hash)).toThrow(/mismatch/);
  await pullFiles(r, undefined, v.hash);
  expect(preparedRuntime(r, v.hash).version).toBe(v.hash);
  rmSync(record);
  symlinkSync(join(root, ".locker/prod/.env"), record);
  await expect(pullFiles(r)).rejects.toThrow(/receipt/);
  expect(() => preparedRuntime(r, v.hash)).toThrow();
  expect(readFileSync(join(root, ".locker/prod/.env"), "utf8")).toBe("sibling");
});
it("rejects two aliases of the selected file before transfer", async () => {
  writeFileSync(join(root, ".locker/.env.preview"), value);
  await expect(pushFiles(r, undefined, "empty")).rejects.toThrow(/collision/);
  expect(fetch).not.toHaveBeenCalled();
});
