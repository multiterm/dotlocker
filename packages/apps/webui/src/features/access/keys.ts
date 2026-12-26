import { isValidOrgName, isValidSegment } from "@dotlocker/shared";
import type { ApiKeyRecord } from "~webui/lib/api";

/** The simple editor represents one subtree, never a file, wildcard selector,
 * nested folder, or different read/write roots. Don't widen them on round-trip. */
export function editableKey(org: string, key: ApiKeyRecord) {
  const path = key.scopes[0]?.path;
  if (!key.userEmail || key.service || key.org !== org || !path || !isValidOrgName(org))
    return null;
  if (key.scopes.some((s) => s.path !== path || (s.access !== "read" && s.access !== "write")))
    return null;
  const parts = path.split("/");
  if (
    parts.shift() !== org ||
    parts.pop() !== "**" ||
    parts.length > 2 ||
    !parts.every(isValidSegment)
  )
    return null;
  return {
    allRepos: parts.length === 0,
    repo: parts[0] ?? "",
    runtime: parts[1] ?? "",
    read: key.scopes.some((s) => s.access === "read"),
    write: key.scopes.some((s) => s.access === "write"),
  };
}

export function keyPath(org: string, allRepos: boolean, repo: string, runtime: string) {
  if (
    !isValidOrgName(org) ||
    (!allRepos && (!isValidSegment(repo) || (runtime !== "" && !isValidSegment(runtime))))
  )
    throw new Error("Choose a single repository and optional runtime.");
  return allRepos ? `${org}/**` : [org, repo, runtime, "**"].filter(Boolean).join("/");
}

export function credentialStatus(key: ApiKeyRecord, now: number) {
  if (key.revokedAt !== null) return "Revoked";
  if (key.expiresAt !== null && key.expiresAt <= now) return "Expired";
  return "Active";
}

const day = 86400000;
export function keyReminder(key: ApiKeyRecord, now: number) {
  if (credentialStatus(key, now) !== "Active") return null;
  if (key.expiresAt === null) return "No expiration. Replace with an expiring key.";
  if (key.expiresAt - now <= 7 * day) return "Expires within 7 days. Prepare a replacement.";
  if (now - key.createdAt >= 90 * day) return "Review rotation: at least 90 days old.";
  return null;
}
