import { createRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { runtimePrefix } from "@dotlocker/shared";
import { AppRoute } from "./app";
import { ReleaseWorkspace } from "~webui/features/releases/ReleaseWorkspace";
import type { Selection } from "~webui/features/releases/review";
import { useRuntimeInventory } from "~webui/lib/runtime-queries";
import { errorMessage } from "~webui/lib/errors";

export const RuntimeReleasesRoute = createRoute({
  getParentRoute: () => AppRoute,
  path: "/releases",
  component: RuntimeReleasesPage,
});

function RuntimeReleasesPage() {
  const inventory = useRuntimeInventory();
  if (inventory.isError)
    return (
      <section className="card">
        <p role="alert">{errorMessage(inventory.error)}</p>
        <button disabled={inventory.isFetching} onClick={() => void inventory.refetch()}>
          Retry
        </button>
      </section>
    );
  if (inventory.isPending) return <p role="status">Loading runtimes…</p>;
  return <AuthorizedReleases choices={inventory.data} />;
}

function AuthorizedReleases({ choices }: { choices: Selection[] }) {
  const [repo, setRepo] = useState("");
  const [runtime, setRuntime] = useState("");
  const repos = [...new Set(choices.map((s) => s.repo))].sort();
  const runtimes = choices.filter((s) => s.repo === repo);
  const scope = runtimes.find((s) => s.runtime === runtime);
  return (
    <>
      <section className="card">
        <h3>Runtime releases</h3>
        <p className="muted">
          Select an authorized runtime to review drafts, compare snapshots or restore a prior
          release.
        </p>
        {!repos.length && (
          <p>
            No visible runtimes. <Link to="/files">Add draft files</Link>
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <select
            aria-label="Repository"
            value={repo}
            onChange={(e) => {
              setRepo(e.target.value);
              setRuntime("");
            }}
          >
            <option value="">Select repository</option>
            {repos.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
          <select
            aria-label="Runtime"
            disabled={!repo}
            value={runtime}
            onChange={(e) => setRuntime(e.target.value)}
          >
            <option value="">Select runtime</option>
            {runtimes.map((r) => (
              <option key={r.runtime}>{r.runtime}</option>
            ))}
          </select>
        </div>
      </section>
      {scope && <ReleaseWorkspace key={runtimePrefix(scope)} scope={scope} />}
    </>
  );
}
