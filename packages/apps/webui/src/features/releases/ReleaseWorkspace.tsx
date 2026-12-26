import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { runtimePrefix, type RuntimeVersion } from "@dotlocker/shared";
import { Table } from "@dotlocker/ui";
import { Dialog } from "~webui/components/Dialog";
import { useSession } from "~webui/lib/session";
import { errorMessage } from "~webui/lib/errors";
import { runtimeKey, useRefreshRuntimes } from "~webui/lib/runtime-queries";
import { Changes, ManifestComparison } from "./ManifestComparison";
import { ApprovalDetails, ReleaseEvidence } from "./ReleaseEvidence";
import {
  confirmReview,
  hasChanges,
  loadReleases,
  reviewRelease,
  type ReleaseReview,
  type Selection,
} from "./review";

export function ReleaseWorkspace({ scope }: { scope: Selection }) {
  const { api, me } = useSession();
  const refresh = useRefreshRuntimes();
  const [review, setReview] = useState<ReleaseReview | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pendingProjection, setPendingProjection] = useState("");
  const query = useQuery({
    queryKey: [
      ...runtimeKey(scope.org),
      "release",
      me?.token.id,
      scope.repo,
      scope.runtime,
      scope.managed,
    ],
    gcTime: 0,
    queryFn: ({ signal }) => loadReleases(api, scope, signal),
  });
  const publish = useMutation({
    mutationFn: (reviewed: ReleaseReview) => confirmReview(api, scope, reviewed),
    onSuccess: (result) => {
      setNotice(
        `${result.created ? "Published" : "Unchanged"}: ${result.version.shortHash}. Deployment routes were not changed.`,
      );
      setPendingProjection(result.projection === "pending" ? result.version.hash : "");
    },
    onError: (reason) => setError(errorMessage(reason)),
    onSettled: async () => {
      setReview(null);
      await refresh();
    },
  });
  const repair = useMutation({
    mutationFn: (hash: string) => api.repairProjection(scope, hash),
    onSuccess: () => {
      setPendingProjection("");
      setNotice("Projection repaired without publishing another version.");
    },
    onError: (reason) => setError(errorMessage(reason)),
    onSettled: refresh,
  });
  const busy = publish.isPending || repair.isPending || query.isFetching;
  const data = query.data;
  const startReview = (restore?: RuntimeVersion) => {
    if (!data || busy) return;
    setNotice("");
    setError("");
    try {
      setReview(reviewRelease(scope, data.head, data.draft, restore));
    } catch (reason) {
      setError(errorMessage(reason));
    }
  };
  if (query.isError)
    return (
      <section className="card">
        <p role="alert">{errorMessage(query.error)}</p>
        <button onClick={() => void query.refetch()}>Refresh</button>
      </section>
    );
  if (!data) return <p role="status">Loading authorized revisions…</p>;
  const { head, draft, versions, changes } = data;
  const dirty = hasChanges(changes);
  return (
    <>
      <section className="card">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3>Draft compared with published</h3>
            <p className="muted">
              {draft.length} draft files · Published:{" "}
              <code>{head?.shortHash ?? "No version yet"}</code>
            </p>
          </div>
          <div className="flex gap-2">
            <button className="secondary" disabled={busy} onClick={() => void refresh()}>
              Refresh
            </button>
            <button disabled={busy || !dirty} onClick={() => startReview()}>
              Review draft
            </button>
          </div>
        </div>
        {error && (
          <p role="alert" className="err">
            {error}
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
        {pendingProjection && pendingProjection === head?.hash && (
          <div role="alert">
            Published successfully. The path cache needs repair.{" "}
            <button disabled={busy} onClick={() => repair.mutate(pendingProjection)}>
              Repair projection
            </button>
          </div>
        )}
        <Changes diff={changes} />
        {dirty && (
          <p className="muted">Publish or resolve draft changes before restoring history.</p>
        )}
      </section>
      <ReleaseEvidence {...data.evidence} />
      <section className="card overflow-x-auto">
        <h3>Release history</h3>
        {data.protected && (
          <p>Protected: publishing and restoring require separate operator approval.</p>
        )}
        <Table caption="Release history" className="min-w-[780px]">
          <thead>
            <tr>
              <th>Version</th>
              <th>Files</th>
              <th>Created by</th>
              <th>Created</th>
              <th>Parent</th>
              <th>Restored from</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {versions.map((version) => (
              <tr key={version.hash} id={`snapshot-${version.hash}`}>
                <td>
                  <code title={version.hash}>{version.shortHash}</code>
                  {version.hash === head?.hash && <span className="pill ml-2">Head</span>}
                </td>
                <td>{version.files.length}</td>
                <td>{version.createdBy ?? "system"}</td>
                <td>{new Date(version.createdAt).toLocaleString()}</td>
                <td>
                  <code>{version.parentHash?.slice(0, 12) ?? "—"}</code>
                </td>
                <td>
                  <code>{version.restoredFrom?.slice(0, 12) ?? "—"}</code>
                </td>
                <td>
                  <button
                    className="secondary inline"
                    disabled={dirty || busy || version.treeHash === head?.treeHash}
                    onClick={() => startReview(version)}
                  >
                    Restore
                  </button>
                </td>
              </tr>
            ))}
            {!versions.length && (
              <tr>
                <td colSpan={7}>No immutable snapshots yet.</td>
              </tr>
            )}
          </tbody>
        </Table>
      </section>
      {versions.length > 1 && <ManifestComparison key={head?.hash} versions={versions} />}
      {review && (
        <Dialog
          title={
            review.request.restoredFrom
              ? `Restore ${review.request.restoredFrom.slice(0, 12)}`
              : "Review publication"
          }
          onClose={() => {
            if (!publish.isPending) setReview(null);
          }}
        >
          <p>
            <code>{runtimePrefix(review.scope)}</code> · Parent:{" "}
            <code className="break-all">{review.request.expectedParentHash ?? "empty"}</code>
          </p>
          <p>This appends an immutable head. It does not deploy or change a stable route.</p>
          {data.protected && <ApprovalDetails review={review} />}
          {!review.request.files.length && (
            <p role="alert">All files will be removed from the published view.</p>
          )}
          <Changes diff={review.changes} />
          <details>
            <summary>Reviewed manifest ({review.request.files.length})</summary>
            {review.request.files.map((f) => (
              <p className="break-all" key={f.path}>
                <code>
                  {f.path} · {f.size} B · {f.sha256}
                </code>
              </p>
            ))}
          </details>
          <div className="actions">
            <button
              className="secondary"
              disabled={publish.isPending}
              onClick={() => setReview(null)}
            >
              Cancel
            </button>
            <button disabled={busy} onClick={() => publish.mutate(review)}>
              {review.request.restoredFrom ? "Create restored head" : "Publish reviewed draft"}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
