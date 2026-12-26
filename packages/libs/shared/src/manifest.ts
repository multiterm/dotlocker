import { InvalidPathError } from "./errors.js";
import { isValidOrgName, isValidSegment, normalizePath } from "./path.js";

export interface RuntimeScope {
  readonly org: string;
  readonly repo: string;
  readonly runtime: string;
}
export interface RuntimeVersionFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}
export interface RuntimeVersion extends RuntimeScope {
  readonly hash: string;
  readonly shortHash: string;
  readonly treeHash: string;
  readonly parentHash: string | null;
  readonly createdAt: number;
  readonly createdBy: string | null;
  readonly restoredFrom?: string | null;
  readonly files: readonly RuntimeVersionFile[];
}

export const isDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function runtimePrefix({ org, repo, runtime }: RuntimeScope): string {
  if (!isValidOrgName(org) || !isValidSegment(repo) || !isValidSegment(runtime))
    throw new InvalidPathError("invalid runtime namespace", "");
  return `${org}/${repo}/${runtime}`;
}

// Reject aliases rather than rewriting them. The client may activate on a case-insensitive disk.
export function canonicalFiles(
  scope: RuntimeScope,
  files: readonly RuntimeVersionFile[],
): RuntimeVersionFile[] {
  const prefix = runtimePrefix(scope);
  if (!Array.isArray(files) || files.length > 1024)
    throw new InvalidPathError("invalid manifest", "");
  const seen = new Set<string>();
  const dirs = new Set<string>();
  let total = 0;
  const normalized = files.map((f: RuntimeVersionFile) => {
    if (
      !f ||
      typeof f.path !== "string" ||
      !isDigest(f.sha256) ||
      !Number.isSafeInteger(f.size) ||
      f.size < 0 ||
      f.size > 256 * 1024 ||
      (total += f.size) > 32 * 1024 * 1024
    )
      throw new InvalidPathError("invalid runtime version manifest", "");
    normalizePath(`${prefix}/${f.path}`);
    const key = f.path.toLowerCase();
    const parts = key.split("/");
    if (
      seen.has(key) ||
      dirs.has(key) ||
      parts.some(
        (part) =>
          part.endsWith(".") ||
          [".git", ".worktrees", ".sandblocks", ".pluto-objects", "locker-details.json"].includes(
            part,
          ),
      )
    )
      throw new InvalidPathError("reserved or duplicate runtime version path", "");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (seen.has(dir)) throw new InvalidPathError("file and directory collision", "");
      dirs.add(dir);
    }
    seen.add(key);
    return { path: f.path, sha256: f.sha256, size: f.size };
  });
  return normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function treePreimage(files: readonly RuntimeVersionFile[]): string {
  return files.map((f) => `${f.path}\0${f.sha256}\0${f.size}\n`).join("");
}
export function versionPreimage(
  scope: RuntimeScope,
  treeHash: string,
  parent: string | null,
): string {
  return `runtime-version-v2\0${runtimePrefix(scope)}\0${treeHash}\0${parent ?? ""}`;
}

export function resolveVersion(versions: readonly RuntimeVersion[], ref: string): RuntimeVersion {
  if (!/^[a-f0-9]{4,64}$/.test(ref)) throw new InvalidPathError("invalid version reference", "");
  const matches = versions.filter((v) => v.hash.startsWith(ref));
  if (matches.length !== 1)
    throw new InvalidPathError(
      matches.length ? "ambiguous version reference" : "unknown version reference",
      "",
    );
  return matches[0];
}
