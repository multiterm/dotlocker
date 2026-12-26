import { useState } from "react";
import { diffManifests, type ManifestDiff, type RuntimeVersion } from "@dotlocker/shared";
import { hasChanges } from "./review";

export function Changes({ diff }: { diff: ManifestDiff }) {
  return (
    <div className="mt-4 grid gap-2">
      {(["added", "changed", "removed"] as const).flatMap((kind) =>
        diff[kind].map((path) => (
          <div
            key={path}
            className="flex items-center gap-3 rounded border border-[var(--pl-line)] px-3 py-2 text-sm"
          >
            <span className="pill capitalize">{kind}</span>
            <code className="break-all">{path}</code>
          </div>
        )),
      )}
      {!hasChanges(diff) && <p className="muted">No changes to file hashes or sizes.</p>}
    </div>
  );
}

export function ManifestComparison({ versions }: { versions: readonly RuntimeVersion[] }) {
  const [left, setLeft] = useState(versions[1].hash);
  const [right, setRight] = useState(versions[0].hash);
  const a = versions.find((v) => v.hash === left),
    b = versions.find((v) => v.hash === right);
  const options = versions.map((version) => (
    <option key={version.hash} value={version.hash}>
      {version.shortHash} · {new Date(version.createdAt).toLocaleString()}
    </option>
  ));
  return (
    <section className="card">
      <h3>Compare snapshots</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <select
          aria-label="Earlier snapshot"
          value={left}
          onChange={(e) => setLeft(e.target.value)}
        >
          {options}
        </select>
        <select
          aria-label="Later snapshot"
          value={right}
          onChange={(e) => setRight(e.target.value)}
        >
          {options}
        </select>
      </div>
      {a && b && <Changes diff={diffManifests(a.files, b.files)} />}
    </section>
  );
}
