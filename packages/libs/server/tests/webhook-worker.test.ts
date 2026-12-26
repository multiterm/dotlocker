import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createOrg,
  createWebhook,
  listWebhookDeliveries,
  listWebhooks,
  openDb,
  openServiceDb,
  operationsStore,
  recordAudit,
  updateWebhook,
  webhookBatch,
  type DB,
} from "../src/index.js";
import { claimDelivery, finishDelivery } from "../src/webhook-outbox.js";
import { runWebhookWorker, webhookTransport } from "../src/webhook-worker.js";

const org = "acme";
const hook = { org, name: "change", url: "https://example.test/events", events: ["put"] };
const actor = { org, tokenId: "actor", ip: null };
const entry = { ...actor, action: "put", path: "acme/app/dev/a", status: 204 } as const;
const pin = { org, url: hook.url, address: "93.184.216.34" };
let root: string;
let file: string;
let db: DB;
let id: string;
let secret: string;
let now: number;
const clock = () => now;
const history = () => listWebhookDeliveries(db, org, id);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dotlocker-worker-"));
  file = join(root, "store.db");
  db = openDb(file);
  createOrg(db, org);
  createOrg(db, "beta");
  const result = createWebhook(db, hook);
  id = result.webhook.id;
  secret = result.secret;
  now = Date.now();
  recordAudit(db, entry);
  vi.spyOn(https, "request").mockImplementation(() => {
    throw new Error("unexpected egress");
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

it("retries after restart with the same signed bytes and ID, but a fresh timestamp", async () => {
  const seen: string[] = [];
  const timestamps: string[] = [];
  const post: Parameters<typeof webhookBatch>[1] = async (
    tenant,
    url,
    { body, headers, signal },
  ) => {
    const timestamp = headers["x-pluto-timestamp"];
    const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    if (
      tenant !== org ||
      url !== hook.url ||
      headers["x-pluto-signature"] !== `sha256=${mac}` ||
      headers["x-pluto-delivery"] !== JSON.parse(body).id ||
      signal.aborted
    )
      throw new Error();
    seen.push(body);
    timestamps.push(timestamp);
    return seen.length === 1 ? 503 : 204;
  };
  expect(await webhookBatch({ db }, post, clock)).toBe(1);
  expect(history()).toMatchObject([
    { attempts: 1, status: "pending", responseStatus: 503, completedAt: null },
  ]);
  db.close();
  db = openServiceDb(file);
  now += 999;
  expect(await webhookBatch({ db }, post, clock)).toBe(0);
  now++;
  expect(await webhookBatch({ db }, post, clock)).toBe(1);
  expect(await webhookBatch({ db }, post, clock)).toBe(0);
  expect(seen).toHaveLength(2);
  expect(seen[1]).toBe(seen[0]);
  expect(timestamps[1]).not.toBe(timestamps[0]);
  expect(JSON.parse(seen[0])).toMatchObject({
    id: history()[0].id,
    org,
    event: "pluto.put",
    data: { path: entry.path },
  });
  expect(history()).toMatchObject([
    { attempts: 2, status: "delivered", responseStatus: 204, completedAt: now },
  ]);
  expect(listWebhooks(db, org)).toMatchObject([{ lastStatus: 204, lastDeliveredAt: now }]);
  expect(JSON.stringify([history(), listWebhooks(db, org), seen]).includes(secret)).toBe(false);
});

it("excludes peer workers and fences a stale completion after the lease expires", async () => {
  const peer = openServiceDb(file);
  try {
    const claim = (await claimDelivery({ db }, now))!;
    expect(await claimDelivery({ db: peer }, now)).toBeNull();
    db.close();
    now += 30_000;
    expect(await webhookBatch({ db: peer }, async () => 200, clock)).toBe(1);
    db = openServiceDb(file);
    await finishDelivery(
      { db },
      claim,
      { status: "failed", response: 404, error: "HTTP 404", available: 0 },
      now + 1,
    );
    expect(history()).toMatchObject([{ status: "delivered", responseStatus: 200, attempts: 2 }]);
    expect(listWebhooks(db, org)[0].lastStatus).toBe(200);
  } finally {
    peer.close();
  }
});

it("rolls completion back with endpoint diagnostics and recovers an abandoned lease", async () => {
  db.exec(
    `CREATE TRIGGER interrupt BEFORE UPDATE ON webhook_endpoints BEGIN SELECT RAISE(ABORT, 'fault'); END`,
  );
  await expect(webhookBatch({ db }, async () => 200, clock)).rejects.toThrow(
    /persistence unavailable/,
  );
  expect(history()).toMatchObject([{ status: "pending", completedAt: null }]);
  db.exec("DROP TRIGGER interrupt");
  now += 30_000;
  await webhookBatch({ db }, async () => 201, clock);
  expect(history()).toMatchObject([{ status: "delivered", attempts: 2, responseStatus: 201 }]);
});

it("dead-letters bounded retries, redacts errors and replays once within the same tenant", async () => {
  const post = vi.fn(async () => {
    throw new Error("private-transport-message");
  });
  const delivery = history()[0].id;
  for (let i = 0; i < 5; i++) {
    expect(await webhookBatch({ db }, post, clock)).toBe(1);
    now += 1000 * 2 ** i;
  }
  expect(await webhookBatch({ db }, post, clock)).toBe(0);
  expect(history()).toMatchObject([
    { status: "failed", attempts: 5, error: "delivery failed", replayable: true },
  ]);
  expect(db.prepare("SELECT error FROM webhook_deliveries").pluck().get()).toBe("delivery failed");
  const operations = operationsStore({ db });
  await expect(operations.replay({ ...actor, org: "beta" }, id, delivery)).rejects.toMatchObject({
    status: 404,
  });
  await operations.replay(actor, id, delivery);
  await expect(operations.replay(actor, id, delivery)).rejects.toMatchObject({ status: 404 });
  await webhookBatch({ db }, async () => 200, clock);
  expect(history()).toMatchObject([{ id: delivery, status: "delivered", attempts: 1 }]);
  expect(await operations.recent(org, 1)).toMatchObject([
    { action: "webhook", path: `${id}/replay/${delivery}` },
  ]);
});

it("holds paused events and never redirects an existing payload to a replacement URL", async () => {
  const post = vi.fn(async () => 204);
  updateWebhook(db, org, id, { enabled: false });
  expect(await webhookBatch({ db }, post, clock)).toBe(0);
  updateWebhook(db, org, id, { enabled: true, url: "https://other.example.test/events" });
  expect(await webhookBatch({ db }, post, clock)).toBe(1);
  expect(post).not.toHaveBeenCalled();
  expect(history()).toMatchObject([
    { status: "failed", error: "destination blocked", replayable: false },
  ]);
  await expect(operationsStore({ db }).replay(actor, id, history()[0].id)).rejects.toMatchObject({
    status: 404,
  });
});

it("does not advertise or replay an unverified legacy failure, or expose its transport error", async () => {
  db.prepare(
    `UPDATE webhook_deliveries SET status='failed', destination_hash=NULL, error='private historical details'`,
  ).run();
  const [item] = history();
  expect(item).toMatchObject({
    status: "failed",
    error: "unverified destination",
    replayable: false,
  });
  expect(JSON.stringify(item)).not.toContain("private historical details");
  await expect(operationsStore({ db }).replay(actor, id, item.id)).rejects.toMatchObject({
    status: 404,
  });
});

it("blocks unsafe URLs, private, ambiguous or malformed pins, and different tenants or paths", async () => {
  for (const url of [
    "http://example.test/events",
    "https://localhost",
    "https://[::1]",
    "https://127.1/",
    "https://example.test:8000/",
    "https://user:pass@example.test/",
    "https://example.test/path?query=fixture",
    "https://example.test/#fragment",
  ]) {
    expect(() => createWebhook(db, { ...hook, url })).toThrow(/HTTPS/);
  }
  for (const address of [
    "10.0.0.1",
    "::1",
    "127.0.0.1",
    "100.100.100.200",
    "169.254.169.254",
    "192.168.1.1",
    "0.0.0.0",
    "invalid",
  ]) {
    expect(() => webhookTransport(JSON.stringify([{ ...pin, address }]))).toThrow(/policy/);
  }
  expect(() => webhookTransport(JSON.stringify([pin, pin]))).toThrow(/policy/);
  const post = webhookTransport(
    JSON.stringify([
      { ...pin, org: "beta" },
      { ...pin, url: `${pin.url}/other` },
    ]),
  );
  await webhookBatch({ db }, post, clock);
  expect(history()).toMatchObject([{ status: "failed", error: "destination blocked" }]);
  expect(https.request).not.toHaveBeenCalled();
});

it("pins TLS to the selected address and host without following HTTP redirects", async () => {
  const destroy = vi.fn();
  vi.mocked(https.request).mockImplementation(((options, callback) => {
    const req = new EventEmitter();
    return Object.assign(req, { end: () => callback({ statusCode: 302, destroy }) });
  }) as typeof https.request);
  await webhookBatch({ db }, webhookTransport(JSON.stringify([pin])), clock);
  expect(https.request).toHaveBeenCalledOnce();
  expect(https.request).toHaveBeenCalledWith(
    expect.objectContaining({
      hostname: pin.address,
      servername: "example.test",
      path: "/events",
      rejectUnauthorized: true,
      headers: expect.objectContaining({ host: "example.test" }),
    }),
    expect.any(Function),
  );
  expect(destroy).toHaveBeenCalled();
  expect(history()).toMatchObject([{ status: "failed", error: "HTTP 302" }]);
});

it("drains at most four active requests on shutdown and leaves unclaimed rows for the next worker", async () => {
  for (let i = 0; i < 5; i++) recordAudit(db, entry);
  const controller = new AbortController();
  let inflight = 0;
  let peak = 0;
  await runWebhookWorker(
    { db },
    async () => {
      peak = Math.max(peak, ++inflight);
      controller.abort();
      await Promise.resolve();
      inflight--;
      return 200;
    },
    controller.signal,
  );
  expect(peak).toBe(4);
  expect(inflight).toBe(0);
  expect(history().filter((item) => item.status === "pending")).toHaveLength(2);
  expect(await webhookBatch({ db }, async () => 204)).toBe(2);
});

it("upgrades v5 transactionally and quarantines legacy rows without proof of destination", async () => {
  db.exec(`DELETE FROM schema_version WHERE version=6;
    DROP INDEX webhook_deliveries_available;
    ALTER TABLE webhook_deliveries DROP COLUMN destination_hash;
    ALTER TABLE webhook_deliveries DROP COLUMN attempts;
    ALTER TABLE webhook_deliveries DROP COLUMN available_at;
    ALTER TABLE webhook_deliveries DROP COLUMN lease_id;
    CREATE TRIGGER interrupt BEFORE INSERT ON schema_version WHEN NEW.version=6 BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  db.close();
  expect(() => openServiceDb(file)).toThrow(/schema/i);
  expect(() => openDb(file)).toThrow(/interrupted/);
  db = new Database(file);
  expect(db.pragma("table_info(webhook_deliveries)")).not.toContainEqual(
    expect.objectContaining({ name: "lease_id" }),
  );
  expect(db.prepare("SELECT max(version) FROM schema_version").pluck().get()).toBe(5);
  db.exec("DROP TRIGGER interrupt");
  db.close();
  db = openDb(file);
  const post = vi.fn(async () => 200);
  expect(await webhookBatch({ db }, post, clock)).toBe(0);
  expect(history()).toMatchObject([{ status: "failed", error: "unverified destination" }]);
  await expect(operationsStore({ db }).replay(actor, id, history()[0].id)).rejects.toMatchObject({
    status: 404,
  });
  expect(post).not.toHaveBeenCalled();
});
