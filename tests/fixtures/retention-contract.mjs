import assert from "node:assert/strict";
import { retentionPreview } from "../../packages/libs/server/dist/index.js";

// Both backends see the same synthetic, metadata-only blob inventory.
export async function exerciseRetention(backend, writer) {
  const now = Date.now();
  const day = 86_400_000;
  const sha256 = "7".repeat(64);
  const inventory = {
    async *inventory() {
      yield { sha256, bytes: 11, modifiedAt: now - day * 30 };
    },
  };
  const upload = { org: "beta", repo: "held", runtime: "dev", sha256, tokenId: "fixture" };
  await writer.stageUpload(upload);
  const preview = (days) => retentionPreview(backend, inventory, { now: now + day * days });
  assert.equal((await preview(0)).protected.count, 1);
  assert.equal((await preview(2)).grace.count, 1);
  assert.deepEqual((await preview(10)).candidates, { count: 1, bytes: 11 });
  assert.equal(await writer.hasUpload(upload), true);
}
