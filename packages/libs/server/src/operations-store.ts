import { NotFoundError } from "@dotlocker/shared";
import type postgres from "postgres";
import {
  recentAudit,
  recordAudit,
  rowToAudit,
  type AuditEntry,
  type AuditRow,
  type AuditWrite,
} from "./audit.js";
import { checkDeadline } from "./authorization.js";
import type { Backend } from "./db/backend.js";
import type { DB } from "./db.js";
import {
  createWebhook,
  deleteWebhook,
  deliveryFor,
  replayDestination,
  listWebhookDeliveries,
  listWebhooks,
  patchSettings,
  prepareWebhook,
  rowToDelivery,
  rowToWebhook,
  updateWebhook,
  type DeliveryRow,
  type WebhookDelivery,
  type WebhookInput,
  type WebhookPatch,
  type WebhookRecord,
  type WebhookRow,
} from "./webhooks.js";

type Actor = Pick<AuditWrite, "org" | "tokenId" | "ip" | "authorizedUntil">;
export interface OperationsStore {
  record(entry: AuditWrite): Promise<void>;
  recent(org: string, limit: number): Promise<readonly AuditEntry[]>;
  list(org: string): Promise<readonly WebhookRecord[]>;
  create(actor: Actor, input: WebhookInput): Promise<{ webhook: WebhookRecord; secret: string }>;
  update(actor: Actor, id: string, patch: WebhookPatch): Promise<WebhookRecord>;
  remove(actor: Actor, id: string): Promise<void>;
  deliveries(org: string, id: string): Promise<readonly WebhookDelivery[]>;
  replay(actor: Actor, id: string, delivery: string): Promise<void>;
}

function change(actor: Actor, path: string, status: number): AuditWrite {
  return { ...actor, action: "webhook", path, status };
}

export function operationsStore({ db, sql }: Backend): OperationsStore {
  return sql ? postgresOperations(sql) : sqliteOperations(db);
}

function sqliteOperations(db: DB): OperationsStore {
  return {
    async record(entry) {
      recordAudit(db, entry);
    },
    async recent(org, limit) {
      return recentAudit(db, org, limit);
    },
    async list(org) {
      return listWebhooks(db, org);
    },
    async create(actor, input) {
      return db
        .transaction(() => {
          const result = createWebhook(db, { ...input, org: actor.org });
          recordAudit(db, change(actor, result.webhook.id, 201));
          return result;
        })
        .immediate();
    },
    async update(actor, id, patch) {
      return db
        .transaction(() => {
          const updated = updateWebhook(db, actor.org, id, patch);
          recordAudit(db, change(actor, id, 200));
          return updated;
        })
        .immediate();
    },
    async remove(actor, id) {
      db.transaction(() => {
        deleteWebhook(db, actor.org, id);
        recordAudit(db, change(actor, id, 204));
      }).immediate();
    },
    async deliveries(org, id) {
      return listWebhookDeliveries(db, org, id);
    },
    async replay(actor, id, delivery) {
      db.transaction(() => {
        const endpoint = db
          .prepare<
            [string, string],
            { url: string }
          >("SELECT url FROM webhook_endpoints WHERE org=? AND id=? AND enabled=1")
          .get(actor.org, id);
        if (!endpoint) throw new NotFoundError();
        const result = db
          .prepare(
            `UPDATE webhook_deliveries SET status='pending', attempts=0,
          available_at=0, lease_id=NULL, error=NULL, completed_at=NULL, response_status=NULL
          WHERE webhook_id=? AND id=? AND status='failed' AND destination_hash=?`,
          )
          .run(id, delivery, replayDestination(endpoint.url));
        if (!result.changes) throw new NotFoundError();
        recordAudit(db, change(actor, `${id}/replay/${delivery}`, 202));
      }).immediate();
    },
  };
}

export async function appendPostgresAudit(
  tx: postgres.TransactionSql,
  { authorizedUntil, ...entry }: AuditWrite,
) {
  checkDeadline(authorizedUntil);
  await tx`INSERT INTO audit (ts,org,token_id,action,path,status,ip,warning)
    VALUES (${Date.now()},${entry.org},${entry.tokenId},${entry.action},${entry.path},
            ${entry.status},${entry.ip},${entry.warning ?? null})`;
  if (entry.org === "-") return checkDeadline(authorizedUntil);
  const rows = await tx<Pick<WebhookRow, "id" | "events" | "url">[]>`
    SELECT id,events,url FROM webhook_endpoints WHERE org=${entry.org} AND enabled=1 ORDER BY id FOR SHARE`;
  for (const row of rows) {
    const item = deliveryFor(row, entry);
    if (!item) continue;
    await tx`INSERT INTO webhook_deliveries (id,webhook_id,event,payload,status,created_at,destination_hash)
      VALUES (${item.id},${row.id},${entry.action},${item.payload},'pending',${item.createdAt},${item.destination})`;
  }
  checkDeadline(authorizedUntil);
}

function postgresOperations(sql: postgres.Sql): OperationsStore {
  // Serialize administration within one organization before locking individual
  // endpoints. Each mutation also reads subscriptions, including wildcard hooks.
  async function lock(tx: postgres.TransactionSql, org: string) {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`webhooks/${org}`},0))`;
  }
  return {
    async record(entry) {
      await sql.begin((tx) => appendPostgresAudit(tx, entry));
    },
    async recent(org, limit) {
      const rows = await sql<AuditRow[]>`SELECT ts,org,token_id,action,path,status,ip,warning
        FROM audit WHERE org=${org} ORDER BY ts DESC, id DESC LIMIT ${limit}`;
      return rows.map(rowToAudit);
    },
    async list(org) {
      const rows = await sql<
        WebhookRow[]
      >`SELECT id,org,name,url,events,enabled,created_at,updated_at,last_delivered_at,last_status
        FROM webhook_endpoints WHERE org=${org} ORDER BY created_at DESC, id`;
      return rows.map(rowToWebhook);
    },
    async create(actor, input) {
      const { name, url, events, id, secret, now } = prepareWebhook(input);
      return sql.begin(async (tx) => {
        await lock(tx, actor.org);
        const [row] = await tx<WebhookRow[]>`INSERT INTO webhook_endpoints
          (id,org,name,url,events,signing_secret,enabled,created_at,updated_at)
          VALUES (${id},${actor.org},${name},${url},${events},${secret},1,${now},${now}) RETURNING *`;
        await appendPostgresAudit(tx, change(actor, id, 201));
        return { webhook: rowToWebhook(row), secret };
      });
    },
    async update(actor, id, patch) {
      return sql.begin(async (tx) => {
        await lock(tx, actor.org);
        const [current] = await tx<
          WebhookRow[]
        >`SELECT * FROM webhook_endpoints WHERE org=${actor.org} AND id=${id} FOR UPDATE`;
        if (!current) throw new NotFoundError();
        const { name, url, events, enabled } = patchSettings(rowToWebhook(current), patch);
        const [row] = await tx<
          WebhookRow[]
        >`UPDATE webhook_endpoints SET name=${name},url=${url},events=${events},
          enabled=${enabled},updated_at=${Date.now()} WHERE org=${actor.org} AND id=${id} RETURNING *`;
        await appendPostgresAudit(tx, change(actor, id, 200));
        return rowToWebhook(row);
      });
    },
    async remove(actor, id) {
      await sql.begin(async (tx) => {
        await lock(tx, actor.org);
        const result = await tx`DELETE FROM webhook_endpoints WHERE org=${actor.org} AND id=${id}`;
        if (!result.count) throw new NotFoundError();
        await appendPostgresAudit(tx, change(actor, id, 204));
      });
    },
    async deliveries(org, id) {
      const [endpoint] = await sql`SELECT id FROM webhook_endpoints WHERE org=${org} AND id=${id}`;
      if (!endpoint) throw new NotFoundError();
      const rows = await sql<
        DeliveryRow[]
      >`SELECT d.id,d.webhook_id,d.event,d.status,d.response_status,
        d.error,d.created_at,d.completed_at,d.attempts,d.destination_hash,
        w.url AS endpoint_url,w.enabled AS endpoint_enabled FROM webhook_deliveries d
        JOIN webhook_endpoints w ON w.id=d.webhook_id WHERE w.org=${org} AND d.webhook_id=${id}
        ORDER BY d.created_at DESC, d.id LIMIT 50`;
      return rows.map(rowToDelivery);
    },
    async replay(actor, id, delivery) {
      await sql.begin(async (tx) => {
        await lock(tx, actor.org);
        const [endpoint] =
          await tx`SELECT url FROM webhook_endpoints WHERE org=${actor.org} AND id=${id} AND enabled=1 FOR UPDATE`;
        if (!endpoint) throw new NotFoundError();
        const result =
          await tx`UPDATE webhook_deliveries SET status='pending', attempts=0, available_at=0,
          lease_id=NULL, error=NULL, completed_at=NULL, response_status=NULL WHERE webhook_id=${id}
          AND id=${delivery} AND status='failed' AND destination_hash=${replayDestination(endpoint.url)}`;
        if (!result.count) throw new NotFoundError();
        await appendPostgresAudit(tx, change(actor, `${id}/replay/${delivery}`, 202));
      });
    },
  };
}
