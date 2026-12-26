import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clientCommands } from "../src/cli.js";
import { resolveFramework } from "../src/config.js";

const org = "acme",
  repo = "portal",
  runtime = "preview";
const prefix = `${org}/${repo}/${runtime}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const entries = ["a.txt", "b.txt"].map((path) => ({ path, sha256: sha(`new-${path}`), size: 9 }));
const treeHash = sha(entries.map((f) => `${f.path}\0${f.sha256}\0${f.size}\n`).join(""));
const hash = sha(`runtime-version\0${treeHash}\0`);
const version = {
  org,
  repo,
  runtime,
  hash,
  shortHash: hash.slice(0, 12),
  treeHash,
  parentHash: null,
  createdAt: 100,
  createdBy: null,
  files: entries,
};
let cwd: string;
let targetDir: string;
function run(name: string, flags: Record<string, unknown> = {}) {
  const command = clientCommands.find((c) => String(c.command).split(" ")[0] === name)!;
  return Promise.resolve(
    command.handler({
      cwd,
      org,
      repo,
      runtime,
      server: "https://stub.invalid",
      targetDir,
      ...flags,
    } as never),
  );
}
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "transfer-test-"));
  targetDir = join(cwd, "active");
  mkdirSync(targetDir);
  for (const { path } of entries) writeFileSync(join(targetDir, path), `old-${path}`);
  vi.stubEnv("DOTLOCKER_TOKEN", "synthetic");
  vi.stubGlobal("fetch", async () => {
    throw new Error("unexpected network call");
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(cwd, { recursive: true, force: true });
});
function changingServer(interrupt: boolean) {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/head")) return Response.json({ version });
    if (url.pathname.startsWith("/v1/resolve/"))
      return Response.json({ files: entries.map((f) => `${prefix}/${f.path}`) });
    const name = url.pathname.split("/").at(-1)!;
    requested.push(name);
    if (requested.length === 2 && interrupt) throw new Error("interrupted");
    const pinned = url.searchParams.get("version") === hash;
    return new Response(`${pinned || requested.length === 1 ? "new" : "changed"}-${name}`);
  });
  return requested;
}
const active = () => entries.map(({ path }) => readFileSync(join(targetDir, path), "utf8"));
it("does not activate the first file when a second download is interrupted", async () => {
  const requested = changingServer(true);
  await expect(run("pull")).rejects.toThrow("interrupted");
  expect(requested).toEqual(["a.txt", "b.txt"]);
  expect(active()).toEqual(["old-a.txt", "old-b.txt"]);
});
it("pins all files to the first authorized version across head changes", async () => {
  changingServer(false);
  await run("pull");
  expect(active()).toEqual(["new-a.txt", "new-b.txt"]);
});
it("retires only unchanged files from the prior pull and preserves unrelated inputs", async () => {
  changingServer(false);
  await run("pull");
  const files = entries.slice(0, 1);
  const tree = sha(files.map((f) => `${f.path}\0${f.sha256}\0${f.size}\n`).join(""));
  const next = sha(`runtime-version-v2\0${prefix}\0${tree}\0${hash}`);
  vi.stubGlobal("fetch", async (input: URL | string) =>
    new URL(input).pathname.endsWith("/head")
      ? Response.json({
          version: {
            ...version,
            files,
            hash: next,
            shortHash: next.slice(0, 12),
            parentHash: hash,
            treeHash: tree,
          },
        })
      : new Response("new-a.txt"),
  );
  writeFileSync(join(targetDir, "note"), "mine");
  writeFileSync(join(targetDir, "b.txt"), "edited");
  await expect(run("pull")).rejects.toThrow(/modified/);
  expect(active()).toEqual(["new-a.txt", "edited"]);
  writeFileSync(join(targetDir, "b.txt"), "new-b.txt");
  await run("pull");
  expect(existsSync(join(targetDir, "b.txt"))).toBe(false);
  expect(readFileSync(join(targetDir, "note"), "utf8")).toBe("mine");
});
it("rejects even an empty local private key before staging any file", async () => {
  const dir = join(cwd, "source");
  mkdirSync(dir);
  writeFileSync(join(dir, ".env.keys"), "");
  writeFileSync(join(dir, ".env.preview"), "");
  await expect(run("stage", { dir })).rejects.toThrow(/private|key/i);
  expect(existsSync(join(targetDir, ".env.keys"))).toBe(false);
  expect(existsSync(join(targetDir, ".env"))).toBe(false);
});
it("fails an explicit missing config instead of selecting defaults", async () => {
  await expect(
    resolveFramework({ cwd, env: {}, flags: { config: "missing.json" } }),
  ).rejects.toThrow(/missing.json/);
});
it("never turns Sandblocks preview into prod based on the Node build mode", async () => {
  const env = { SANDBLOCKS_RUNTIME: "preview", NODE_ENV: "production" };
  writeFileSync(
    join(cwd, "dotlocker.config.json"),
    JSON.stringify({ org, repo, runtimeMap: { production: "prod", preview: "preview" } }),
  );
  expect((await resolveFramework({ cwd, env, flags: {} })).runtime).toBe("preview");
  await expect(resolveFramework({ cwd, env, flags: { runtime: "prod" } })).rejects.toThrow(
    /conflict/i,
  );
});
