import { createRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AppRoute } from "./app";
import { useSession } from "~webui/lib/session";
import { runtimeKey } from "~webui/lib/runtime-queries";

export const StorageRoute = createRoute({
  getParentRoute: () => AppRoute,
  path: "/storage",
  component: StoragePage,
});

function Paths({ title, paths, empty }: { title: string; paths: string[]; empty: string }) {
  return (
    <section className="card">
      <h3>{title}</h3>
      {paths.length ? (
        paths.map((path) => (
          <code key={path} className="block break-all py-1">
            {path}
          </code>
        ))
      ) : (
        <p>{empty}</p>
      )}
    </section>
  );
}

function StoragePage() {
  const { api, org, me } = useSession();
  const query = useQuery({
    queryKey: [...runtimeKey(org), "storage", me?.token.id],
    queryFn: ({ signal }) => api.storageStatus(org, signal),
    enabled: !!me && me.token.org === org,
    gcTime: 0,
  });
  // A failed refresh must not leave the last authorized inventory on screen.
  const status = query.isSuccess && !query.isFetching ? query.data : undefined;
  return (
    <div className="grid gap-5">
      <section className="card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3>Storage paths in {org}</h3>
            <p>
              Compare published heads and unversioned paths with the active projection. Unpublished
              changes to a versioned runtime are excluded.
            </p>
          </div>
          <button
            className="secondary"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            Run check
          </button>
        </div>
        {query.isError && (
          <p role="alert">
            Could not verify storage paths. Check administrator access and storage availability.
          </p>
        )}
        {query.isFetching && <p role="status">Checking storage…</p>}
        {status && (
          <>
            <p>
              {status.backend === "garage" ? "S3-compatible" : "Filesystem"} · {status.files}{" "}
              expected paths · {status.objects} stored paths · {status.bytes.toLocaleString()}{" "}
              logical bytes
            </p>
            <p>
              Checked {new Date(status.checkedAt).toLocaleString()}. Showing up to 100 paths per
              list.
            </p>
          </>
        )}
      </section>
      {status && (
        <div className="grid gap-4 md:grid-cols-2">
          <Paths
            title="Missing projection paths"
            paths={status.missing}
            empty="No missing projection paths."
          />
          <Paths
            title="Unexpected projection paths"
            paths={status.orphaned}
            empty="No unexpected projection paths."
          />
        </div>
      )}
      <section className="card">
        <h3>Review only</h3>
        <p>
          This comparison does not verify object digests, inspect snapshot contents or authorize
          deletion. Recheck after concurrent writes and confirm the published version before
          repairing a projection.
        </p>
      </section>
    </div>
  );
}
