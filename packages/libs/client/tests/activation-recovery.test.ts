import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { activate, preparedRuntime, runtimeTarget } from "../src/activation.js";
import { resolveFramework, type ResolvedFramework } from "../src/config.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

const rename = vi.mocked(renameSync);
let workspace: string;
let resolved: ResolvedFramework;
let target: string;
const first = "a".repeat(64);
const next = "b".repeat(64);
function file(version: string) {
  const body = Buffer.from(`EXAMPLE=encrypted:${version[0].repeat(132)}`);
  return {
    body,
    path: ".env",
    size: body.length,
    sha256: createHash("sha256").update(body).digest("hex"),
  };
}
function publish(version: string) {
  activate(resolved, target, "pull", [file(version)], { preview: version });
}
function stages() {
  return readdirSync(join(workspace, ".locker")).filter((name) =>
    name.startsWith(".dotlocker-stage-"),
  );
}
function interrupt(): never {
  throw new Error("fixture rename failure");
}

beforeEach(async () => {
  workspace = mkdtempSync(join(tmpdir(), "dotlocker-activation-"));
  writeFileSync(
    join(workspace, "dotlocker.config.json"),
    JSON.stringify({
      profile: "sandblocks",
      org: "acme",
      repo: "portal",
      runtimeMap: { preview: "preview" },
    }),
  );
  resolved = await resolveFramework({
    cwd: workspace,
    env: { SANDBLOCKS_RUNTIME: "preview" },
    flags: {},
  });
  target = runtimeTarget(resolved);
  mkdirSync(join(workspace, ".locker", "prod"), { recursive: true });
  writeFileSync(join(workspace, ".locker", "prod", ".env"), "sibling");
  publish(first);
});

afterEach(() => {
  rename.mockReset();
  try {
    expect(readFileSync(join(workspace, ".locker", "prod", ".env"), "utf8")).toBe("sibling");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it.each(["file", "receipt"])(
  "preserves the last valid preparation on %s replacement failure",
  async (step) => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    if (step === "receipt") rename.mockImplementationOnce(actual.renameSync);
    rename.mockImplementationOnce(interrupt);
    expect(() => publish(next)).toThrow(/fixture rename failure/);
    expect(preparedRuntime(resolved, first).sha256).toBe(file(first).sha256);
    expect(() => preparedRuntime(resolved, next)).toThrow();
    expect(stages()).toEqual([]);
  },
);

it("retains a private backup if even restoration fails and rejects both pins until repaired", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  rename
    .mockImplementationOnce(actual.renameSync)
    .mockImplementationOnce(interrupt)
    .mockImplementationOnce(interrupt);
  expect(() => publish(next)).toThrow(/fixture rename failure/);
  expect(() => preparedRuntime(resolved, first)).toThrow();
  expect(() => preparedRuntime(resolved, next)).toThrow();
  expect(stages()).toHaveLength(1);
  const backup = join(workspace, ".locker", stages()[0], "previous");
  expect(statSync(backup).mode & 0o777).toBe(0o600);
  expect(createHash("sha256").update(readFileSync(backup)).digest("hex")).toBe(file(first).sha256);
  publish(first);
  expect(preparedRuntime(resolved, first).version).toBe(first);
});
