import { InvalidPathError } from "./errors.js";
import { isDigest, runtimePrefix, type RuntimeScope } from "./manifest.js";

// The client selector grammar is narrower than the legacy REST path grammar.
export const clientNamePattern = /^[a-z0-9][a-z0-9._-]{0,62}$/;
export const metadataRead = "dotlocker:metadata:read";
export const ciphertextRead = "dotlocker:secrets:read";

export const integrations = [
  "sandblocks",
  "envx",
  "rune",
  "github-actions",
  "docker",
  "kubernetes",
  "mcp",
] as const;
export type Integration = (typeof integrations)[number];

const instructions: Record<Integration, readonly [string, string]> = {
  sandblocks: [
    "Map one environment to this runtime in the repository config. Review dotlocker init --profile sandblocks --dry-run in a new workspace.",
    "Prepare outside build caches. Verify the running candidate separately before any route change.",
  ],
  envx: [
    "Load only the prepared .env in the selected runtime directory. Supply the decryption key separately to the application.",
    "Keep platform bindings. Reject collisions, missing names and undecrypted values before starting.",
  ],
  rune: [
    "Run preparation as a separate uncached task. Exclude runtime files and receipts from the task graph.",
    "Run rune start without retrieval credentials. Check what the process loaded, not just task success.",
  ],
  "github-actions": [
    "Restrict the preparation job to a protected environment and trusted revisions. Never inject credentials for an untrusted pull request.",
    "Use step-only bindings. Exclude runtime files and receipts from caches, logs and artifacts.",
  ],
  docker: [
    "Prepare on a private volume outside the image build context. Never put credentials or runtime files in image layers.",
    "Mount the prepared runtime read-only for the application. Keep transport credentials out of the container.",
  ],
  kubernetes: [
    "Use an init container with a dedicated retrieval binding and private volume. Pin the version at preparation.",
    "Mount the prepared runtime read-only in the workload without the retrieval credential. No operator is installed.",
  ],
  mcp: [
    "Launch over stdio in a trusted workspace. Pin its config in the host, not in tool arguments.",
    "Use pluto_doctor for local selection and pluto_health for authorized metadata. No ciphertext access or deployment tools are needed.",
  ],
};

/** This is a review preview, not a job manifest, credential, or access decision. */
export function integrationSetup(
  scope: RuntimeScope,
  integration: Integration,
  version: string | null,
  files?: readonly { path: string }[],
) {
  const namespace = runtimePrefix(scope);
  if (
    !integrations.includes(integration) ||
    !clientNamePattern.test(scope.repo) ||
    !clientNamePattern.test(scope.runtime)
  )
    throw new InvalidPathError("invalid integration or runtime selector", "");
  const common = {
    integration,
    check: `dotlocker doctor --runtime=${scope.runtime} --json`,
    instructions: instructions[integration],
  };
  if (integration === "mcp")
    return {
      ...common,
      namespace,
      prepare: null,
      managedLayout: null,
      requiredGrants: [metadataRead],
      resource: { path: `${namespace}/**`, access: "read" as const },
      preview: { mcpServers: { dotlocker: { command: "dotlocker-mcp" } } },
    };
  if (!version) throw new InvalidPathError("no reviewed snapshot", "");
  return {
    ...common,
    ...readOnlyDeployment(scope, version),
    managedLayout: !files
      ? "unknown"
      : files.length === 1 && files[0].path === ".env"
        ? "single-env"
        : "incompatible",
    preview: {
      runtime: scope.runtime,
      version,
      cache: false,
      layout: "directory",
      file: ".env",
      cascade: false,
      autoDetect: false,
      expand: false,
      override: false,
    },
  };
}

/** Requirements, not an authorization decision or proof of a running version.
 * Only project known-safe fields: a resolved client may also contain secrets. */
export function readOnlyDeployment(scope: RuntimeScope, version: string) {
  const namespace = runtimePrefix(scope);
  const { org, repo, runtime } = scope;
  if (!clientNamePattern.test(repo) || !clientNamePattern.test(runtime) || !isDigest(version))
    throw new InvalidPathError("expected client selectors and a canonical version", "");
  return {
    namespace,
    version,
    requiredGrants: [metadataRead, ciphertextRead],
    resource: { path: `${namespace}/**`, access: "read" as const },
    prepare: `dotlocker pull --org=${org} --repo=${repo} --runtime=${runtime} --version=${version}`,
  };
}
