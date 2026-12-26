import {
  assertNamespace,
  canonicalFiles,
  diffManifests,
  runtimePrefix,
  type CommitRequest,
  type ManifestDiff,
  type RuntimeScope,
  type RuntimeVersion,
  type RuntimeVersionFile,
} from "@dotlocker/shared";
import type { PlutoApi } from "../../lib/api";

export type Selection = RuntimeScope & { managed: boolean };
export interface ReleaseReview {
  scope: RuntimeScope;
  request: CommitRequest;
  changes: ManifestDiff;
}
export function hasChanges(diff: ManifestDiff) {
  return !!(diff.added.length + diff.removed.length + diff.changed.length);
}
export async function loadReleases(api: PlutoApi, scope: Selection, signal: AbortSignal) {
  const [head, history, { files }] = await Promise.all([
    api.runtimeHead(scope, signal),
    api.runtimeHistory(scope, signal),
    api.files(scope.org, scope.repo, scope.runtime, "draft", signal),
  ]);
  if ((head?.hash ?? null) !== (history.versions[0]?.hash ?? null))
    throw new Error("Published revision changed while loading. Refresh to review the new head.");
  const draft = canonicalFiles(
    scope,
    files.map((f) => ({ path: f.relPath, size: f.size, sha256: f.sha256 })),
  );
  return { head, draft, ...history, changes: diffManifests(head?.files ?? [], draft) };
}

// Make a value copy at review time. Confirmation must never fetch a newer
// parent, substitute the current query cache or retarget another namespace.
export function reviewRelease(
  scope: Selection,
  head: RuntimeVersion | null,
  draft: readonly RuntimeVersionFile[],
  restore?: RuntimeVersion,
): ReleaseReview {
  if (head) assertNamespace(scope, head);
  if (restore) assertNamespace(scope, restore);
  if (restore && (!head || hasChanges(diffManifests(head.files, draft))))
    throw new Error("Resolve unpublished draft changes before restoring.");
  const files = canonicalFiles(scope, restore?.files ?? draft);
  if (scope.managed && (files.length !== 1 || files[0].path !== ".env"))
    throw new Error("Managed releases require exactly one encrypted .env.");
  const changes = diffManifests(head?.files ?? [], files);
  if (!hasChanges(changes)) throw new Error("No manifest changes to publish.");
  const { org, repo, runtime } = scope;
  return {
    scope: { org, repo, runtime },
    changes,
    request: {
      files,
      expectedParentHash: head?.hash ?? null,
      ...(restore ? { source: "restore", restoredFrom: restore.hash } : { source: "draft" }),
    },
  };
}
export function confirmReview(api: PlutoApi, scope: Selection, review: ReleaseReview) {
  if (runtimePrefix(scope) !== runtimePrefix(review.scope))
    throw new Error("Scope changed. Review again.");
  return api.commitRuntime(review.scope, review.request);
}
