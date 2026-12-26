import { z } from "zod";
import { createHash } from "node:crypto";
import {
  ConfigError,
  digestSchema,
  ForbiddenError,
  observedRelease,
  runtimePrefix,
  runtimeScopeSchema,
  treePreimage,
  type CommitRequest,
  type RuntimeScope,
  type RuntimeVersion,
} from "@dotlocker/shared";
import type { RequestToken } from "./authorization.js";
import { authorityId } from "./authority.js";

const approval = z
  .strictObject({
    publisher: z.strictObject({ kind: z.enum(["subject", "local-token"]), id: authorityId }),
    expiresAt: z.int().positive(),
    treeHash: digestSchema,
    expectedParentHash: digestSchema.nullable(),
    source: z.enum(["draft", "upload", "restore"]),
    restoredFrom: digestSchema.optional(),
  })
  .refine((row) => (row.source === "restore") === (row.restoredFrom !== undefined));
const policySchema = z
  .array(
    z.strictObject({
      ...runtimeScopeSchema.shape,
      approvals: z.array(approval).max(64),
    }),
  )
  .max(1000);

/** Operator-owned allowlist, independent of the caller and ordinary write grants.
 * A protected namespace with no approvals is frozen. No REST self-approval. */
export function releasePolicy(raw = process.env.DOTLOCKER_RELEASE_POLICY) {
  const rules = new Map<string, z.infer<typeof approval>[]>();
  try {
    for (const row of policySchema.parse(JSON.parse(raw ?? "[]"))) {
      const prefix = runtimePrefix(row);
      if (rules.has(prefix)) throw new Error();
      rules.set(prefix, row.approvals);
    }
  } catch {
    throw new ConfigError("PLUTO_CONFIG_INVALID", "Invalid release policy");
  }
  return {
    protected: (scope: RuntimeScope) => rules.has(runtimePrefix(scope)),
    // The route canonicalizes the files first. The parent/manifest guards run again under lock.
    authorize(scope: RuntimeScope, token: RequestToken, request: CommitRequest) {
      const approvals = rules.get(runtimePrefix(scope));
      if (!approvals) return undefined;
      const treeHash = createHash("sha256").update(treePreimage(request.files)).digest("hex");
      const allowed = approvals.find(
        (a) =>
          a.treeHash === treeHash &&
          a.expectedParentHash === request.expectedParentHash &&
          a.source === (request.source ?? "upload") &&
          a.restoredFrom === request.restoredFrom &&
          a.expiresAt > Date.now() &&
          (token.authority
            ? a.publisher.kind === "subject" && a.publisher.id === token.authority.subject
            : a.publisher.kind === "local-token" && a.publisher.id === token.id),
      );
      if (!allowed) throw new ForbiddenError();
      return allowed.expiresAt;
    },
  };
}

/** Implementations must authenticate the candidate and preparation source themselves.
 * By default there is no reader. serve can opt into signed file observations. */
export type ReleaseEvidenceReader = (scope: RuntimeScope, signal: AbortSignal) => Promise<unknown>;
export async function readEvidence(
  scope: RuntimeScope,
  versions: readonly RuntimeVersion[],
  read?: ReleaseEvidenceReader,
) {
  const unknown = { prepared: null, running: null };
  if (!read || !versions.length) return unknown;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, 2500);
    });
    const { org, repo, runtime } = scope;
    const raw = await Promise.race([timeout, read({ org, repo, runtime }, controller.signal)]);
    return observedRelease(scope, versions, raw);
  } catch {
    // A failing collector must not disclose upstream details or disable immutable reads.
    return unknown;
  } finally {
    clearTimeout(timer);
  }
}
