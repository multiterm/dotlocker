import { randomUUID } from "node:crypto";
import type { Backend } from "./db/backend.js";

export interface DeliveryClaim {
  id: string;
  webhook_id: string;
  event: string;
  payload: string;
  destination_hash: string;
  attempts: number;
  lease_id: string;
  org: string;
  url: string;
  signing_secret: string;
}

export interface Outcome {
  status: "pending" | "failed" | "delivered";
  response: number | null;
  error: string | null;
  available: number;
}

// Hold the database lock only long enough to acquire a lease. A crashed or
// disconnected worker is recoverable, and cannot overwrite a later attempt.
export async function claimDelivery(
  { db, sql }: Backend,
  now: number,
): Promise<DeliveryClaim | null> {
  const lease = randomUUID();
  const expires = now + 30_000;
  if (sql) {
    const [claim] = await sql<DeliveryClaim[]>`WITH candidate AS (
      SELECT d.id FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id=d.webhook_id
      WHERE d.status='pending' AND d.available_at<=${now} AND w.enabled=1 AND d.destination_hash IS NOT NULL
      ORDER BY d.available_at,d.created_at,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED
    ) UPDATE webhook_deliveries d SET available_at=${expires},lease_id=${lease},attempts=d.attempts+1
      FROM candidate c, webhook_endpoints w WHERE d.id=c.id AND w.id=d.webhook_id
      RETURNING d.id,d.webhook_id,d.event,d.payload,d.destination_hash,d.attempts,d.lease_id,w.org,w.url,w.signing_secret`;
    return claim ?? null;
  }
  return db
    .transaction(() => {
      const row = db
        .prepare<[number], DeliveryClaim>(
          `SELECT d.id,d.webhook_id,d.event,d.payload,d.destination_hash,
      d.attempts,w.org,w.url,w.signing_secret FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id=d.webhook_id
      WHERE d.status='pending' AND d.available_at<=? AND w.enabled=1 AND d.destination_hash IS NOT NULL
      ORDER BY d.available_at,d.created_at,d.id LIMIT 1`,
        )
        .get(now);
      if (!row) return null;
      db.prepare(
        `UPDATE webhook_deliveries SET available_at=?,lease_id=?,attempts=attempts+1 WHERE id=?`,
      ).run(expires, lease, row.id);
      return { ...row, attempts: row.attempts + 1, lease_id: lease };
    })
    .immediate();
}

export async function finishDelivery(
  { db, sql }: Backend,
  claim: DeliveryClaim,
  outcome: Outcome,
  now: number,
) {
  const { status, error, response, available } = outcome;
  const completed = status === "pending" ? null : now;
  if (sql) {
    await sql.begin(async (tx) => {
      // Administration locks endpoint before deliveries, so use the same order here.
      const [endpoint] =
        await tx`SELECT id FROM webhook_endpoints WHERE id=${claim.webhook_id} AND org=${claim.org} FOR UPDATE`;
      if (!endpoint) return;
      const result =
        await tx`UPDATE webhook_deliveries SET status=${status},response_status=${response},
        error=${error},completed_at=${completed},available_at=${available},lease_id=NULL
        WHERE id=${claim.id} AND webhook_id=${claim.webhook_id} AND status='pending' AND lease_id=${claim.lease_id}`;
      if (result.count)
        await tx`UPDATE webhook_endpoints SET last_delivered_at=${now},last_status=${response}
        WHERE id=${claim.webhook_id} AND org=${claim.org} AND url=${claim.url}`;
    });
    return;
  }
  db.transaction(() => {
    const result = db
      .prepare(
        `UPDATE webhook_deliveries SET status=?,response_status=?,error=?,
      completed_at=?,available_at=?,lease_id=NULL WHERE id=? AND webhook_id=? AND status='pending' AND lease_id=?`,
      )
      .run(
        status,
        response,
        error,
        completed,
        available,
        claim.id,
        claim.webhook_id,
        claim.lease_id,
      );
    if (result.changes)
      db.prepare(
        `UPDATE webhook_endpoints SET last_delivered_at=?,last_status=? WHERE id=? AND org=? AND url=?`,
      ).run(now, response, claim.webhook_id, claim.org, claim.url);
  }).immediate();
}
