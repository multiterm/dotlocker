import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import {
  createOrg,
  openDb,
  openServiceDb,
  operationsStore,
  SqliteMetadataStore,
} from "../packages/libs/server/dist/index.js";
import { exerciseMetadata, exerciseMisboundHead } from "./fixtures/metadata-contract.mjs";
import { exerciseOperations } from "./fixtures/operations-contract.mjs";
import { exerciseRetention } from "./fixtures/retention-contract.mjs";

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), "dotlocker-metadata-"));
  const path = join(dir, "fixture.db");
  const db = openDb(path);
  t.after(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  createOrg(db, "acme");
  createOrg(db, "beta");
  return { path, db };
}

test("SQLite namespace, publication and draft contract across connections and restart", async (t) => {
  const { path, db } = database(t);
  const peer = openServiceDb(path);
  let restored;
  try {
    restored = await exerciseMetadata(new SqliteMetadataStore(db), new SqliteMetadataStore(peer));
  } finally {
    peer.close();
    db.close();
  }
  const restarted = openServiceDb(path);
  try {
    assert.deepEqual(
      await new SqliteMetadataStore(restarted).head("acme", "portal", "preview"),
      restored,
    );
  } finally {
    restarted.close();
  }
});

test("SQLite refuses a migrated head pointing outside the requested namespace", async (t) => {
  const { db } = database(t);
  await exerciseMisboundHead(new SqliteMetadataStore(db), async (hash) => {
    db.prepare(
      "INSERT INTO runtime_heads (org,repo,runtime,version_hash) VALUES ('acme','consumer','prod',?)",
    ).run(hash);
  });
});

test("SQLite retention uses a consistent metadata inventory without changing active uploads", async (t) => {
  const { path, db } = database(t);
  const peer = openServiceDb(path);
  try {
    db.pragma("query_only=ON");
    await exerciseRetention({ db }, new SqliteMetadataStore(peer));
  } finally {
    peer.close();
  }
});

test("SQLite audit and signed delivery contract across independent connections and restart", async (t) => {
  const { path, db } = database(t);
  const peer = openServiceDb(path);
  let result;
  try {
    result = await exerciseOperations({ db }, { db: peer });
  } finally {
    peer.close();
    db.close();
  }
  const restarted = openServiceDb(path);
  try {
    const operations = operationsStore({ db: restarted });
    const [row] = await operations.deliveries("acme", result.id);
    assert.equal(row.id, result.deliveryId);
    assert.equal(row.status, "delivered");
    await operations.remove({ org: "acme", tokenId: "fixture", ip: null }, result.id);
    assert.deepEqual(await operations.list("acme"), []);
  } finally {
    restarted.close();
  }
});

test(
  "two simultaneous SQLite writers on independent threads cannot both initialize a head",
  { timeout: 15000 },
  async (t) => {
    const { path, db } = database(t);
    const workers = [0, 1].map(
      (index) =>
        new Worker(new URL("./fixtures/metadata-writer.mjs", import.meta.url), {
          workerData: { path, index },
          env: {},
        }),
    );
    try {
      const ready = await Promise.all(workers.map((worker) => once(worker, "message")));
      assert.deepEqual(ready, [["ready"], ["ready"]]);
      const results = workers.map((worker) => once(worker, "message"));
      for (const worker of workers) worker.postMessage("publish");
      assert.deepEqual((await Promise.all(results)).flat().sort(), ["PLUTO_CONFLICT", "created"]);
      assert.equal((await new SqliteMetadataStore(db).versions("acme", "portal", "dev")).length, 1);
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  },
);
