import {
  ForbiddenError,
  InvalidPathError,
  isDigest,
  NotFoundError,
  runtimePrefix,
  type RuntimeScope,
  type RuntimeVersion,
} from "@dotlocker/shared";
import type { FileRecord } from "./file-records.js";
import type { MetadataStore } from "./metadata-store.js";
import type { ObjectStore } from "./object-store.js";
import { verifiedBlob } from "./projection.js";

export function revision(query: unknown, machine: boolean) {
  const { version, view } = query as { version?: string; view?: string };
  if (
    (view !== undefined && view !== "draft" && view !== "published") ||
    (version !== undefined && (!isDigest(version) || view === "draft"))
  )
    throw new InvalidPathError("invalid revision selector", "");
  if (view === "draft" && machine) throw new ForbiddenError();
  return { version, view };
}
type Selection = ReturnType<typeof revision>;

async function pinned(
  metadata: MetadataStore,
  org: string,
  repo: string | undefined,
  runtime: string | undefined,
  hash: string,
) {
  if (!repo || !runtime) throw new InvalidPathError("version requires a runtime", "");
  const version = await metadata.version({ org, repo, runtime }, hash);
  if (!version) throw new NotFoundError();
  return version;
}
function records(version: RuntimeVersion): (FileRecord & { versionHash: string })[] {
  const { org, repo, runtime, createdAt, createdBy } = version;
  return version.files.map(({ path, sha256, size }) => ({
    org,
    repo,
    runtime,
    relPath: path,
    path: `${runtimePrefix(version)}/${path}`,
    sha256,
    size,
    versionHash: version.hash,
    uploadedBy: createdBy,
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
  }));
}

export async function listRevision(
  metadata: MetadataStore,
  org: string,
  repo: string | undefined,
  runtime: string | undefined,
  selection: Selection,
) {
  if (selection.version)
    return records(await pinned(metadata, org, repo, runtime, selection.version));
  const drafts = await metadata.listFiles(org, repo, runtime);
  if (selection.view === "draft") return drafts;
  const heads = await metadata.heads(org, repo, runtime);
  const committed = new Set(heads.map(runtimePrefix));
  // Unversioned legacy paths remain visible to older clients, but never in
  // explicitly published views or as a fallback for a missing snapshot file.
  const legacy =
    selection.view === "published" ? [] : drafts.filter((f) => !committed.has(runtimePrefix(f)));
  return [...legacy, ...heads.flatMap(records)].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
}

// Include path-only legacy objects only when the default read would also use
// that fallback. A cache delete can fail after the tombstone has committed.
export async function resolveRevision(
  metadata: MetadataStore,
  store: ObjectStore,
  parts: string[],
  selection: Selection,
) {
  const [org, repo, runtime] = parts;
  const prefix = parts.join("/");
  const records = await listRevision(metadata, org, repo, runtime, selection);
  const paths = new Set(records.map((file) => file.path));
  if (!selection.version && !selection.view) {
    for (const path of await store.list(prefix)) {
      if (!path.startsWith(`${prefix}/`) || paths.has(path)) continue;
      const [, , name, leaf] = path.split("/");
      if (leaf && ((await metadata.hasHead(org, repo, name)) || (await metadata.getFile(path))))
        continue;
      paths.add(path);
    }
  }
  return [...paths].filter((path) => path.startsWith(`${prefix}/`)).sort();
}

export async function readRevision(
  metadata: MetadataStore,
  store: ObjectStore,
  path: string,
  selection: Selection,
) {
  const [org, repo, runtime, ...parts] = path.split("/");
  if (!runtime || !parts.length) {
    if (selection.version || selection.view) throw new NotFoundError();
    return store.read(path);
  }
  const scope: RuntimeScope = { org, repo, runtime };
  const version = selection.version
    ? await pinned(metadata, org, repo, runtime, selection.version)
    : selection.view === "draft"
      ? null
      : await metadata.head(org, repo, runtime);
  if (version) {
    const file = version.files.find((f) => f.path === parts.join("/"));
    if (!file) throw new NotFoundError();
    return verifiedBlob(store, file);
  }
  if (selection.view === "published") throw new NotFoundError();
  const draft = await metadata.getFile(path);
  if (draft && draft.deletedAt === null) return verifiedBlob(store, draft);
  if (
    draft ||
    selection.view === "draft" ||
    (await metadata.hasHead(scope.org, scope.repo, scope.runtime))
  )
    throw new NotFoundError();
  return store.read(path);
}
