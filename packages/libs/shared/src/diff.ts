import type { RuntimeVersionFile } from "./manifest.js";

export interface ManifestDiff {
  added: string[];
  changed: string[];
  removed: string[];
  unchanged: string[];
}

/** Metadata comparison only; callers authorize both manifests before comparing. */
export function diffManifests(
  before: readonly RuntimeVersionFile[],
  after: readonly RuntimeVersionFile[],
): ManifestDiff {
  const left = new Map(before.map((f) => [f.path, f]));
  const right = new Map(after.map((f) => [f.path, f]));
  const result: ManifestDiff = { added: [], changed: [], removed: [], unchanged: [] };
  for (const path of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const a = left.get(path),
      b = right.get(path);
    if (!a) result.added.push(path);
    else if (!b) result.removed.push(path);
    else if (a.sha256 !== b.sha256 || a.size !== b.size) result.changed.push(path);
    else result.unchanged.push(path);
  }
  return result;
}
