import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, stat, rm, chmod, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./machine-control.mjs";
test("machine CLI pins credentials, reserves private secret output and requires confirmation without retries", async () => {
  const root = await mkdtemp(join(tmpdir(), "dotlocker-cli-"));
  const file = join(root, "credential"),
    target = join(root, "result"),
    input = join(root, "input");
  const token = "tnk_" + "a".repeat(43),
    outputs = [],
    calls = [];
  await writeFile(
    file,
    JSON.stringify({ service: "dotlocker", url: "https://locker.example", token }),
    { mode: 0o600 },
  );
  await writeFile(input, "PRIVATE_CONTENT", { mode: 0o600 });
  const options = {
    output: (value) => outputs.push(value),
    fetcher: async (url, init) => {
      calls.push({ url, init });
      return new Response("PRIVATE_CONTENT");
    },
  };
  const args = [
    "get",
    "--credentials",
    file,
    "--path",
    "acme/repo/dev/file",
    "--secret-output",
    target,
  ];
  try {
    assert.equal(await main(args, options), 1);
    assert.equal(calls.length, 0);
    assert.equal(await main([...args, "--confirm"], options), 0);
    assert.equal(await readFile(target, "utf8"), "PRIVATE_CONTENT");
    assert.equal((await stat(target)).mode & 0o777, 0o600);
    assert.equal(calls[0].init.redirect, "error");
    assert.equal(calls[0].url, "https://locker.example/v1/files/acme/repo/dev/file");
    assert.equal(await main([...args, "--confirm"], options), 1);
    assert.equal(calls.length, 1);
    for (const extra of [
      ["--token", token],
      ["--url", "https://other.example"],
    ])
      assert.equal(await main(["access", "--credentials", file, ...extra], options), 1);
    assert.equal(
      await main(
        ["put", "--credentials", file, "--path", "acme/repo/dev/file", "--input-file", input],
        options,
      ),
      1,
    );
    assert.equal(
      await main(
        [
          "get",
          "--credentials",
          file,
          "--path",
          "acme/repo/../file",
          "--secret-output",
          target,
          "--confirm",
        ],
        options,
      ),
      1,
    );
    await chmod(file, 0o644);
    assert.equal(await main(["access", "--credentials", file], options), 1);
    await chmod(file, 0o600);
    const link = join(root, "link");
    await symlink(file, link);
    assert.equal(await main(["access", "--credentials", link], options), 1);
    const before = calls.length;
    assert.equal(
      await main(
        [
          "put",
          "--credentials",
          file,
          "--path",
          "acme/repo/dev/file",
          "--input-file",
          input,
          "--confirm",
        ],
        {
          ...options,
          fetcher: async () => {
            calls.push({});
            throw Error(token);
          },
        },
      ),
      1,
    );
    assert.equal(calls.length, before + 1);
    assert.equal(outputs.at(-1).resultUnconfirmed, true);
    assert.ok(!JSON.stringify(outputs).includes(token));
    assert.ok(!JSON.stringify(outputs).includes("PRIVATE_CONTENT"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
