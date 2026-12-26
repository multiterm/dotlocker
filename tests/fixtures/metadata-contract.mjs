import assert from "node:assert/strict";
import { createHash } from "node:crypto";

// The caller supplies two independent connections to an empty disposable store
// with the organizations 'acme' and 'beta' already provisioned.
export async function exerciseMetadata(store, peer) {
  const scope = { org: "acme", repo: "portal", runtime: "preview" };
  const data = (body) => ({
    ...scope,
    files: [
      {
        path: "file.txt",
        sha256: createHash("sha256").update(body).digest("hex"),
        size: Buffer.byteLength(body),
      },
    ],
    expectedParentHash: null,
    createdBy: null,
  });
  const initial = data("one");
  const versions = await Promise.all(
    [{}, { org: "beta" }, { repo: "other" }, { runtime: "dev" }].map((delta) =>
      store.commitVersion({ ...initial, ...delta }),
    ),
  );
  assert.equal(new Set(versions.map(({ version }) => version.hash)).size, 4);
  assert.equal(new Set(versions.map(({ version }) => version.treeHash)).size, 1);
  const first = versions[0].version;
  const repeat = await peer.commitVersion({ ...initial, expectedParentHash: first.hash });
  assert.equal(repeat.created, false);
  assert.deepEqual(repeat.version, first);
  assert.equal(await store.version({ ...scope, org: "beta" }, first.hash), null);

  const upload = { ...scope, tokenId: "fixture", sha256: first.files[0].sha256 };
  await store.stageUpload(upload);
  assert.equal(await peer.hasUpload(upload), true);
  assert.equal(await peer.hasUpload({ ...upload, tokenId: "other" }), false);
  assert.equal(await peer.hasUpload({ ...upload, runtime: "dev" }), false);

  for (const [runtime, parent] of [
    ["race", null],
    [scope.runtime, first.hash],
  ]) {
    const attempts = await Promise.allSettled(
      [store, peer].map((writer, index) =>
        writer.commitVersion({ ...data(`writer-${index}`), runtime, expectedParentHash: parent }),
      ),
    );
    const winners = attempts.filter((result) => result.status === "fulfilled");
    assert.equal(winners.length, 1);
    assert.equal(
      attempts.find((result) => result.status === "rejected").reason.code,
      "PLUTO_CONFLICT",
    );
    const head = await peer.head(scope.org, scope.repo, runtime);
    assert.deepEqual(head, winners[0].value.version);
    assert.equal(head.parentHash, parent);
    assert.equal((await store.versions(scope.org, scope.repo, runtime)).length, parent ? 2 : 1);
  }
  const head = await store.head(scope.org, scope.repo, scope.runtime);
  const restored = await peer.commitVersion({
    ...initial,
    source: "restore",
    restoredFrom: first.hash,
    expectedParentHash: head.hash,
  });
  assert.notEqual(restored.version.hash, first.hash);
  assert.equal(restored.version.restoredFrom, first.hash);
  const path = "acme/portal/preview/file.txt";
  const guard = { expectedDigest: first.files[0].sha256 };
  const expired = { ...guard, authorizedUntil: Date.now() - 1 };
  await assert.rejects(store.upsertFile(path, Buffer.from("late"), null, expired), {
    code: "PLUTO_TOKEN_EXPIRED",
  });
  await assert.rejects(peer.markDeleted(path, expired), { code: "PLUTO_TOKEN_EXPIRED" });
  assert.equal((await peer.getFile(path)).sha256, first.files[0].sha256);
  await peer.upsertFile(path, Buffer.from("review"), null, guard);
  await assert.rejects(store.markDeleted(path, guard), { code: "PLUTO_CONFLICT" });
  await assert.rejects(
    store.commitVersion({ ...data("overwrite"), expectedParentHash: restored.version.hash }),
    { code: "PLUTO_CONFLICT" },
  );
  return restored.version;
}

// The legacy foreign key proves only that a hash exists. An interrupted or
// incorrect migration must not make another namespace's version readable.
export async function exerciseMisboundHead(store, bind) {
  const scope = { org: "acme", repo: "consumer", runtime: "prod" };
  const files = [
    { path: "other.txt", size: 1, sha256: createHash("sha256").update("x").digest("hex") },
  ];
  const { version } = await store.commitVersion({
    ...scope,
    org: "beta",
    files,
    createdBy: null,
    expectedParentHash: null,
  });
  await bind(version.hash);
  const args = [scope.org, scope.repo, scope.runtime];
  const conflict = { code: "PLUTO_CONFLICT" };
  await assert.rejects(store.head(...args), conflict);
  await assert.rejects(store.heads(scope.org), conflict);
  await assert.rejects(store.headFile(...args, "other.txt"), conflict);
  await assert.rejects(store.committedPaths(...args), conflict);
  for (const expectedParentHash of [null, version.hash])
    await assert.rejects(
      store.commitVersion({ ...scope, files, createdBy: null, expectedParentHash }),
      conflict,
    );
  assert.deepEqual(await store.versions(...args), []);
}
