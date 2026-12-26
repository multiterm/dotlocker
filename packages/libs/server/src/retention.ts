import { ConfigError, isDigest } from "@dotlocker/shared";
import type { Backend } from "./db/backend.js";

export interface BlobInfo {
  readonly sha256: string;
  readonly bytes: number;
  readonly modifiedAt: number;
}
export interface BlobInventory {
  inventory(): AsyncIterable<BlobInfo>;
}

const maxRows = 100_000;
const dayMs = 86_400_000;

// The content store is shared across tenants. Do not filter roots by org or
// current heads: even an old manifest may be deployed or used for a restore.
// Read all references in one statement so they reflect one database snapshot.
const references = `SELECT sha256, NULL AS released_at FROM runtime_version_files
  UNION ALL SELECT sha256, deleted_at FROM file_records
  UNION ALL SELECT sha256, expires_at FROM runtime_uploads
  UNION ALL SELECT COALESCE(p.sha256,f.sha256), NULL FROM public_files p
    LEFT JOIN file_records f ON f.path=p.path AND f.org=p.org
  LIMIT ${maxRows + 1}`;
type Reference = { sha256: string; released_at: number | string | null };

function invalid(): never {
  throw new Error("Incomplete or invalid retention inventory");
}
function timestamp(value: number | string) {
  if (typeof value === "string" && !/^\d+$/.test(value)) invalid();
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) invalid();
  return n;
}
function group() {
  return { count: 0, bytes: 0 };
}

/** Aggregate operator preview only. There is intentionally no delete plan,
 * digest list, tenant-facing endpoint, or authority to act on a stale scan. */
export async function retentionPreview(
  { db, sql }: Backend,
  store: BlobInventory,
  { graceDays = 7, now = Date.now() }: { graceDays?: number; now?: number } = {},
) {
  if (
    !Number.isSafeInteger(graceDays) ||
    graceDays < 1 ||
    graceDays > 3650 ||
    !Number.isSafeInteger(now) ||
    now <= 0
  )
    throw new ConfigError("PLUTO_CONFIG_INVALID", "Invalid retention policy");
  const cutoff = now - dayMs * graceDays;
  const inventory = new Map<string, BlobInfo>();
  for await (const item of store.inventory()) {
    if (
      inventory.size >= maxRows ||
      !isDigest(item.sha256) ||
      inventory.has(item.sha256) ||
      !Number.isSafeInteger(item.bytes) ||
      item.bytes < 0 ||
      !Number.isSafeInteger(item.modifiedAt) ||
      item.modifiedAt < 0
    )
      invalid();
    inventory.set(item.sha256, item);
  }
  // The query is static and has no external identifiers or interpolated inputs.
  const rows = sql
    ? await sql.unsafe<Reference[]>(references)
    : db.prepare<[], Reference>(references).all();
  if (rows.length > maxRows) invalid();
  const releases = new Map<string, number>();
  for (const { sha256, released_at } of rows) {
    if (!isDigest(sha256)) invalid();
    const released = released_at === null ? Infinity : timestamp(released_at);
    releases.set(sha256, Math.max(released, releases.get(sha256) ?? 0));
  }
  let missingProtected = 0;
  for (const [sha256, released] of releases) {
    if (released >= now && !inventory.has(sha256)) missingProtected++;
  }
  const retained = group(),
    grace = group(),
    untracked = group(),
    candidates = group();
  for (const { sha256, modifiedAt, bytes } of inventory.values()) {
    const released = releases.get(sha256);
    // Unknown provenance is not evidence of deletion. An expired upload may
    // refer to a newer copy; give both the object and last reference a grace period.
    const bucket =
      released === undefined
        ? untracked
        : released >= now
          ? retained
          : Math.max(released, modifiedAt) >= cutoff
            ? grace
            : candidates;
    bucket.count++;
    bucket.bytes += bytes;
    if (!Number.isSafeInteger(bucket.bytes)) invalid();
  }
  return {
    previewOnly: true as const,
    checkedAt: now,
    graceDays,
    history: "retain-all" as const,
    protected: retained,
    grace,
    untracked,
    missingProtected,
    candidates: missingProtected ? null : candidates,
  };
}
