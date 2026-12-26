import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, statSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distCli = resolve(__dirname, "..", "dist", "cli.js");
const clientBin = resolve(__dirname, "../../client/dist/bin.js");

describe("dotlocker built CLI (dist/cli.js)", () => {
  it("emits a non-empty bundle (> 2kB)", () => {
    // The entry is a thin launcher; the real code lives in dist/chunks/*, so
    // measure the entry plus its chunks.
    const chunksDir = resolve(__dirname, "..", "dist", "chunks");
    let size = statSync(distCli).size;
    if (existsSync(chunksDir)) {
      for (const f of readdirSync(chunksDir)) {
        if (f.endsWith(".js")) size += statSync(resolve(chunksDir, f)).size;
      }
    }
    expect(size).toBeGreaterThan(2048);
  });

  it("prints the command list when invoked with --help", () => {
    const stdout = execFileSync(process.execPath, [distCli, "--help"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    expect(stdout).toContain("dotlocker");
    expect(stdout).toContain("serve");
    expect(stdout).toContain("pull");
    expect(stdout).toContain("exec");
    expect(stdout).toContain("capabilities");
  });

  it.each([distCli, clientBin])("redacts parser and handler failures in %s", (bin) => {
    for (const [args, code] of [
      [
        ["pull", "--version", "001234567890", "--config", "does-not-exist.json"],
        "DOTLOCKER_CONFIG_MISSING",
      ],
      [["status", "--not-an-option"], "DOTLOCKER_CONFIG_INVALID"],
    ] as const) {
      const result = spawnSync(process.execPath, [bin, ...args, "--json"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, CI: "1" },
      });
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr)).toEqual({ error: code, exitCode: 2 });
    }
  });

  it("exits 0 on --help", () => {
    let exitCode = -1;
    try {
      execFileSync(process.execPath, [distCli, "--help"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      exitCode = 0;
    } catch (err: unknown) {
      const e = err as { status?: number };
      exitCode = typeof e.status === "number" ? e.status : -1;
    }
    expect(exitCode).toBe(0);
  });
});
