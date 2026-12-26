import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { operationsStore, webhookBatch } from "../../packages/libs/server/dist/index.js";

// Independent connections, synthetic metadata and intercepted POSTs only.
export async function exerciseOperations(backend, other) {
  const api = operationsStore(backend);
  const peer = operationsStore(other);
  const actor = { org: "acme", tokenId: "fixture", ip: null };
  const outsider = { ...actor, org: "beta" };
  const input = { name: "release", url: "https://example.test/events", events: ["version"] };
  const { webhook, secret } = await api.create(actor, input);
  const { id } = webhook;
  assert.deepEqual(await peer.list("acme"), [webhook]);
  assert.equal(Object.hasOwn(webhook, "signing_secret"), false);
  assert.equal(JSON.stringify(webhook).includes(secret), false);
  assert.equal(typeof webhook.createdAt, "number");
  assert.deepEqual(await peer.list("beta"), []);
  await assert.rejects(peer.update(outsider, id, { name: "other" }), { status: 404 });
  await assert.rejects(peer.remove(outsider, id), { status: 404 });
  await assert.rejects(peer.deliveries("beta", id), { status: 404 });
  await peer.update(actor, id, { enabled: false });
  const event = { ...actor, action: "version", path: "acme/portal/preview", status: 201 };
  await api.record(event);
  assert.deepEqual(await peer.deliveries("acme", id), []);
  await peer.update(actor, id, { enabled: true });
  await api.record(event);
  const [recent] = await peer.recent("acme", 1);
  assert.equal(typeof recent.ts, "number");
  assert.equal(recent.action, "version");
  assert.deepEqual(await peer.recent("beta", 10), []);
  const pending = await peer.deliveries("acme", id);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, "pending");
  const deliveryId = pending[0].id;
  let now = Date.now();
  const sends = [];
  async function post(org, url, { headers, body }) {
    const mac = createHmac("sha256", secret)
      .update(`${headers["x-pluto-timestamp"]}.${body}`)
      .digest("hex");
    if (
      org !== actor.org ||
      url !== input.url ||
      headers["x-pluto-delivery"] !== deliveryId ||
      headers["x-pluto-signature"] !== `sha256=${mac}`
    )
      throw new Error("unexpected delivery");
    sends.push(body);
    return [503, 403, 204][sends.length - 1];
  }
  const drain = (db) => webhookBatch(db, post, () => now);
  const counts = await Promise.all([drain(backend), drain(other)]);
  assert.deepEqual(counts.sort(), [0, 1]);
  assert.equal(sends.length, 1);
  assert.equal(await drain(backend), 0);
  now += 1000;
  assert.equal(await drain(other), 1);
  const [failed] = await api.deliveries(actor.org, id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.attempts, 2);
  assert.equal(failed.replayable, true);
  await api.update(actor, id, { enabled: false });
  assert.equal((await peer.deliveries(actor.org, id))[0].replayable, false);
  await assert.rejects(peer.replay(actor, id, deliveryId), { status: 404 });
  await api.update(actor, id, { enabled: true });
  assert.equal(failed.completedAt, now);
  await assert.rejects(peer.replay(outsider, id, deliveryId), { status: 404 });
  await peer.replay(actor, id, deliveryId);
  assert.equal(await drain(backend), 1);
  assert.equal(sends.length, 3);
  assert.equal(new Set(sends).size, 1);
  const [result] = await peer.deliveries(actor.org, id);
  assert.equal(result.id, deliveryId);
  assert.equal(result.status, "delivered");
  assert.equal(result.replayable, false);
  assert.equal(result.responseStatus, 204);
  assert.equal(Object.hasOwn(result, "payload"), false);
  assert.equal((await api.list("acme"))[0].lastStatus, 204);
  return { id, deliveryId };
}
