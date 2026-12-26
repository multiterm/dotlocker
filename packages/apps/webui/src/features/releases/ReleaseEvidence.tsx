import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  deploymentState,
  observationFreshnessMs,
  treePreimage,
  type Preparation,
  type RunningEvidence,
} from "@dotlocker/shared";
import type { ReleaseReview } from "./review";

function Snapshot({ name, receipt }: { name: string; receipt: Preparation | null }) {
  return (
    <div className="min-w-0">
      <dt className="font-semibold">{name}</dt>
      <dd className="m-0 break-all">
        {!receipt ? (
          "Unknown"
        ) : (
          <>
            <a href={`#snapshot-${receipt.version}`} title={receipt.version}>
              {receipt.version.slice(0, 12)}
            </a>
            {" · "}
            {receipt.candidate}
            <div>
              Source: <code>{receipt.revision}</code>
            </div>
            <div>Prepared: {new Date(receipt.preparedAt).toLocaleString()}</div>
          </>
        )}
      </dd>
    </div>
  );
}

export function ReleaseEvidence({
  prepared,
  running,
}: {
  prepared: Preparation | null;
  running: RunningEvidence | null;
}) {
  // Even an idle tab must not present expired observations as current.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const remaining = running.observedAt + observationFreshnessMs + 1 - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setTick((t) => t + 1), remaining);
    return () => clearTimeout(timer);
  }, [running]);
  const state = deploymentState(prepared, running);
  return (
    <section className="card">
      <h3>Deployment evidence</h3>
      <p role="status">
        Candidate vs. process: <strong>{state}</strong>
      </p>
      {state === "unknown" && (
        <p>
          Both a verified preparation and a running-process observation are required. A published
          head or healthy API is not proof of activation.
        </p>
      )}
      {state === "stale" && (
        <p>The last observation is over five minutes old. Refresh before relying on it.</p>
      )}
      {state === "drifted" && (
        <p>
          The process does not match the reviewed preparation. Check the candidate and source
          revision before changing routes.
        </p>
      )}
      <dl className="grid gap-4 sm:grid-cols-2">
        <Snapshot name="Prepared candidate" receipt={prepared} />
        <Snapshot name="Last observed process" receipt={running} />
      </dl>
      {running && (
        <p>
          Loaded: {new Date(running.loadedAt).toLocaleString()} · Observed:{" "}
          {new Date(running.observedAt).toLocaleString()}
        </p>
      )}
    </section>
  );
}

export function ApprovalDetails({ review }: { review: ReleaseReview }) {
  const input = treePreimage(review.request.files);
  const tree = useQuery({
    queryKey: ["review-tree", input],
    gcTime: 0,
    queryFn: async () => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    },
  });
  return (
    <p className="break-all">
      Protected runtime. An operator must approve this {review.request.source} for your identity,
      this parent and tree:{" "}
      <code>{tree.isError ? "unavailable" : (tree.data ?? "Computing…")}</code>. Confirming here
      does not grant approval.
    </p>
  );
}
