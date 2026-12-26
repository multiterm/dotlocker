import { InvalidPathError, runtimePrefix, type RuntimeScope } from "@dotlocker/shared";

/** Deployment-owned allowlist of ciphertext-only namespaces, never a request flag. */
export function runtimePolicy(configured?: readonly string[]) {
  const raw = process.env.DOTLOCKER_MANAGED_RUNTIMES;
  const names: unknown = configured ?? (raw === undefined ? [] : JSON.parse(raw));
  if (!Array.isArray(names)) throw new InvalidPathError("invalid managed runtimes", "");
  const managed = new Set<string>();
  for (const prefix of names) {
    if (typeof prefix !== "string") throw new InvalidPathError("invalid managed runtime", "");
    const [org, repo, runtime] = prefix.split("/");
    if (runtimePrefix({ org, repo, runtime }) !== prefix)
      throw new InvalidPathError("invalid managed runtime", "");
    managed.add(prefix);
  }
  return {
    isManaged: (scope: RuntimeScope) => managed.has(runtimePrefix(scope)),
    managedPath: (path: string) => managed.has(path.split("/").slice(0, 3).join("/")),
  };
}
export type RuntimePolicy = ReturnType<typeof runtimePolicy>;
