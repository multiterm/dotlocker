import { createHash } from "node:crypto";
import {
  canonicalFiles,
  ConflictError,
  normalizePath,
  NotFoundError,
  runtimePrefix,
  type RuntimeVersion,
  type RuntimeVersionFile,
} from "@dotlocker/shared";
import { checkDeadline } from "./authorization.js";
import type { MetadataStore } from "./metadata-store.js";
import type { ObjectStore } from "./object-store.js";

export async function verifiedBlob(store: ObjectStore, file: RuntimeVersionFile) {
  const body = await store.readBlob(file.sha256);
  if (body.length !== file.size || createHash("sha256").update(body).digest("hex") !== file.sha256)
    throw new ConflictError("object does not match manifest");
  return body;
}

// This is a rebuildable path cache, never the authority for a committed read.
// Nothing here changes the head, file records, history or digest-addressed blobs.
export async function project(
  store: ObjectStore,
  metadata: MetadataStore,
  version: RuntimeVersion,
  until: number,
) {
  const { org, repo, runtime } = version;
  const prefix = runtimePrefix(version);
  async function current() {
    checkDeadline(until);
    if ((await metadata.head(org, repo, runtime))?.hash !== version.hash)
      throw new ConflictError("head changed");
    checkDeadline(until);
  }

  // Validate the entire listing, even for injected adapters, before turning
  // any returned key into a delete. Verify the bounded manifest before pruning
  // obsolete paths: a file in one version can be a directory in the next.
  const files = canonicalFiles(version, version.files);
  await current();
  const obsolete = new Set<string>();
  for (const path of await store.list(prefix)) {
    if (!path.startsWith(`${prefix}/`) || normalizePath(path).joined !== path || obsolete.has(path))
      throw new ConflictError("invalid projection listing");
    obsolete.add(path);
  }
  const replacements = new Map<string, Buffer>();
  for (const file of files) {
    checkDeadline(until);
    const path = `${prefix}/${file.path}`;
    obsolete.delete(path);
    replacements.set(path, await verifiedBlob(store, file));
  }
  for (const path of obsolete) {
    await current();
    try {
      await store.delete(path);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
  }
  for (const [path, body] of replacements) {
    await current();
    await store.write(path, body);
  }
  // A newer head can win during the last adapter call as well.
  await current();
}
