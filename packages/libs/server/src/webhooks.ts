import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { InvalidPathError, NotFoundError } from "@dotlocker/shared";
import type { AuditEntry } from "./audit.js";
import type { DB } from "./db.js";

export interface WebhookRecord {
  readonly id: string;
  readonly org: string;
  readonly name: string;
  readonly url: string;
  readonly events: readonly string[];
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastDeliveredAt: number | null;
  readonly lastStatus: number | null;
}
export type WebhookInput = Pick<WebhookRecord, "name" | "url" | "events">;
export type WebhookPatch = Partial<WebhookInput & { enabled: boolean }>;
export interface WebhookDelivery {
  readonly id: string;
  readonly webhookId: string;
  readonly event: string;
  readonly status: "pending" | "delivered" | "failed";
  readonly responseStatus: number | null;
  readonly error: string | null;
  readonly createdAt: number;
  readonly completedAt: number | null;
  readonly attempts: number;
  readonly replayable: boolean;
}

export interface WebhookRow {
  id: string;
  org: string;
  name: string;
  url: string;
  events: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  last_delivered_at: number | null;
  last_status: number | null;
}
export interface DeliveryRow {
  id: string;
  webhook_id: string;
  event: string;
  status: WebhookDelivery["status"];
  response_status: number | null;
  error: string | null;
  created_at: number;
  completed_at: number | null;
  attempts: number;
  destination_hash: string | null;
  endpoint_url: string;
  endpoint_enabled: number;
}

export function webhookUrl(input: string): URL {
  const url = typeof input === "string" && input.length <= 2048 ? URL.parse(input) : null;
  if (
    !url ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#") ||
    !url.hostname.includes(".") ||
    url.hostname.endsWith(".") ||
    url.hostname.endsWith(".localhost") ||
    isIP(url.hostname) ||
    url.hostname.includes(":")
  ) {
    throw new InvalidPathError(
      "expected HTTPS webhook URL without credentials, query or fragment",
      "",
    );
  }
  return url;
}

const actions = new Set([
  "*",
  "get",
  "put",
  "delete",
  "deny",
  "auth_fail",
  "resolve",
  "version",
  "warning",
  "auth",
  "org",
  "token",
  "grant",
  "access_request",
  "webhook",
  "user",
]);

function settings(input: WebhookInput) {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 100) throw new InvalidPathError("invalid webhook name", "");
  const events = Array.isArray(input.events) ? [...new Set(input.events)] : [];
  if (
    !events.length ||
    events.length !== input.events.length ||
    events.some((e) => !actions.has(e))
  )
    throw new InvalidPathError("invalid webhook events", "");
  return { name, url: webhookUrl(input.url).href, events: JSON.stringify(events.sort()) };
}

export function prepareWebhook(input: WebhookInput) {
  return {
    ...settings(input),
    id: `whk_${randomBytes(12).toString("base64url")}`,
    secret: `plwhsec_${randomBytes(32).toString("base64url")}`,
    now: Date.now(),
  };
}

export function patchSettings(current: WebhookRecord, patch: WebhookPatch) {
  const enabled = patch.enabled === undefined ? current.enabled : patch.enabled;
  if (typeof enabled !== "boolean") throw new InvalidPathError("invalid webhook state", "");
  return { ...settings({ ...current, ...patch }), enabled: enabled ? 1 : 0 };
}

export function rowToWebhook(row: WebhookRow): WebhookRecord {
  let url = "";
  try {
    url = webhookUrl(row.url).href;
  } catch {
    // Old endpoints can contain credentials. Require a safe replacement before reuse.
  }
  return {
    id: row.id,
    org: row.org,
    name: row.name,
    url,
    events: JSON.parse(row.events),
    enabled: Boolean(row.enabled),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastDeliveredAt: row.last_delivered_at == null ? null : Number(row.last_delivered_at),
    lastStatus: row.last_status,
  };
}

export function replayDestination(url: string): string | null {
  try {
    return webhookUrl(url).href === url ? destinationHash(url) : null;
  } catch {
    return null;
  }
}

export function rowToDelivery(row: DeliveryRow): WebhookDelivery {
  const legacy = row.status !== "delivered" && !row.destination_hash;
  // Historic transport errors may contain credentials or response details.
  const error =
    row.error &&
    /^(HTTP [1-5]\d\d|delivery failed|destination blocked|attempt limit)$/.test(row.error)
      ? row.error
      : row.error
        ? "delivery failed"
        : null;
  return {
    id: row.id,
    webhookId: row.webhook_id,
    event: row.event,
    status: legacy ? "failed" : row.status,
    responseStatus: row.response_status,
    error: legacy ? "unverified destination" : error,
    createdAt: Number(row.created_at),
    completedAt: row.completed_at == null ? null : Number(row.completed_at),
    attempts: row.attempts,
    replayable:
      row.status === "failed" &&
      !legacy &&
      row.endpoint_enabled === 1 &&
      row.destination_hash === replayDestination(row.endpoint_url),
  };
}

export function destinationHash(url: string) {
  return createHash("sha256").update(url).digest("hex");
}

// The same serialized bytes and delivery ID survive every attempt. No request
// body, token secret, query string, or signing credential belongs in an event.
export function deliveryFor(row: Pick<WebhookRow, "events" | "url">, entry: AuditEntry) {
  const events = JSON.parse(row.events) as string[];
  if (!events.includes("*") && !events.includes(entry.action)) return null;
  const id = `whd_${randomUUID()}`;
  const createdAt = Date.now();
  const payload = JSON.stringify({
    id,
    event: `pluto.${entry.action}`,
    createdAt,
    org: entry.org,
    data: {
      tokenId: entry.tokenId,
      action: entry.action,
      path: entry.path,
      status: entry.status,
      ip: entry.ip,
      warning: entry.warning ?? null,
    },
  });
  return { id, createdAt, payload, destination: destinationHash(row.url) };
}

// Preserve the synchronous SQLite operator API. HTTP uses the async operations
// adapter so a mutation, its audit and all associated outbox rows commit together.
export function listWebhooks(db: DB, org: string): readonly WebhookRecord[] {
  return db
    .prepare<
      [string],
      WebhookRow
    >("SELECT * FROM webhook_endpoints WHERE org=? ORDER BY created_at DESC, id")
    .all(org)
    .map(rowToWebhook);
}

function getWebhook(db: DB, org: string, id: string): WebhookRecord {
  const row = db
    .prepare<[string, string], WebhookRow>("SELECT * FROM webhook_endpoints WHERE id=? AND org=?")
    .get(id, org);
  if (!row) throw new NotFoundError("webhook not found");
  return rowToWebhook(row);
}

export function createWebhook(db: DB, input: WebhookInput & { org: string }) {
  const { name, url, events, id, secret, now } = prepareWebhook(input);
  db.prepare(
    `INSERT INTO webhook_endpoints (id,org,name,url,events,signing_secret,enabled,created_at,updated_at)
    VALUES (?,?,?,?,?,?,1,?,?)`,
  ).run(id, input.org, name, url, events, secret, now, now);
  return { webhook: getWebhook(db, input.org, id), secret };
}

export function updateWebhook(db: DB, org: string, id: string, patch: WebhookPatch): WebhookRecord {
  const { name, url, events, enabled } = patchSettings(getWebhook(db, org, id), patch);
  db.prepare(
    `UPDATE webhook_endpoints SET name=?,url=?,events=?,enabled=?,updated_at=? WHERE id=? AND org=?`,
  ).run(name, url, events, enabled, Date.now(), id, org);
  return getWebhook(db, org, id);
}

export function deleteWebhook(db: DB, org: string, id: string): void {
  const result = db.prepare("DELETE FROM webhook_endpoints WHERE id=? AND org=?").run(id, org);
  if (!result.changes) throw new NotFoundError("webhook not found");
}

export function listWebhookDeliveries(
  db: DB,
  org: string,
  id: string,
  limit = 50,
): readonly WebhookDelivery[] {
  getWebhook(db, org, id);
  return db
    .prepare<[string, string, number], DeliveryRow>(
      `SELECT d.id,d.webhook_id,d.event,d.status,d.response_status,d.error,d.created_at,
       d.completed_at,d.attempts,d.destination_hash,w.url AS endpoint_url,w.enabled AS endpoint_enabled
       FROM webhook_deliveries d
    JOIN webhook_endpoints w ON w.id=d.webhook_id WHERE d.webhook_id=? AND w.org=?
    ORDER BY d.created_at DESC, d.id LIMIT ?`,
    )
    .all(id, org, Math.max(1, Math.min(200, Math.trunc(limit))))
    .map(rowToDelivery);
}

export function queueWebhookEvent(db: DB, entry: AuditEntry): void {
  if (entry.org === "-") return;
  const rows = db
    .prepare<
      [string],
      Pick<WebhookRow, "id" | "events" | "url">
    >("SELECT id,events,url FROM webhook_endpoints WHERE org=? AND enabled=1")
    .all(entry.org);
  for (const row of rows) {
    const delivery = deliveryFor(row, entry);
    if (!delivery) continue;
    const { id, payload, createdAt, destination } = delivery;
    db.prepare(
      `INSERT INTO webhook_deliveries (id,webhook_id,event,payload,status,created_at,destination_hash)
      VALUES (?,?,?,?,'pending',?,?)`,
    ).run(id, row.id, entry.action, payload, createdAt, destination);
  }
}
