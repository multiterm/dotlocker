import { z } from "zod";
import {
  ciphertextRead,
  isValidOrgName,
  isValidSegment,
  metadataRead,
  validateScopes,
} from "@dotlocker/shared";
import type { TokenRecord } from "./tokens.js";
import {
  authorityId as id,
  authorityJson,
  credential,
  scopeFields,
  tenancyBindings,
  tenancyOrigin,
} from "./authority.js";

export class MachineError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const keySchema = z.object({
  ...scopeFields,
  id,
  service: z.literal("dotlocker"),
  owner: z.object({
    ...scopeFields,
    type: z.literal("project"),
    organizationId: id,
    projectId: id,
  }),
  grants: z
    .array(z.string().min(1).max(160))
    .min(1)
    .max(64)
    .refine((values) => new Set(values).size === values.length),
  expiresAt: z.number().int().positive(),
  revokedAt: z.null(),
});
const policySchema = z
  .array(
    z
      .object({
        keyId: id,
        organizationId: id,
        projectId: id,
        org: z.string().refine(isValidOrgName),
        repo: z.string().refine(isValidSegment),
        scopes: z
          .array(
            z.object({ path: z.string().max(1024), access: z.enum(["read", "write"]) }).strict(),
          )
          .min(1)
          .max(64),
      })
      .strict(),
  )
  .max(1000);
export const machineOperations = {
  metadata: metadataRead,
  resolve: metadataRead,
  head: metadataRead,
  versions: metadataRead,
  get: ciphertextRead,
  put: "dotlocker:files:write",
  delete: "dotlocker:files:delete",
} as const;
export function machineOperation(method: string, route: string | undefined) {
  if (method === "GET" && route === "/v1/control/access") return "access";
  if (method === "GET" && route === "/v1/files-meta/*") return "metadata";
  if (method === "GET" && route === "/v1/resolve/*") return "resolve";
  if (method === "GET" && route === "/v1/runtimes/:org/:repo/:runtime/head") return "head";
  if (method === "GET" && route === "/v1/runtimes/:org/:repo/:runtime/versions") return "versions";
  if (route === "/v1/files/*") {
    if (method === "GET") return "get";
    if (method === "PUT") return "put";
    if (method === "DELETE") return "delete";
  }
  throw new MachineError(403, "DOTLOCKER_MACHINE_OPERATION_FORBIDDEN");
}
/** Explicit local policy plus online authority. Never consult off/shadow mode or user grants. */
export async function verifyMachine(
  token: string,
  options: { env?: NodeJS.ProcessEnv; fetcher?: typeof fetch } = {},
) {
  if (token.length !== 47 || !/^tnk_[A-Za-z0-9_-]{43}$/.test(token))
    throw new MachineError(401, "DOTLOCKER_TENANCY_KEY_REQUIRED");
  const env = options.env ?? process.env;
  let key: z.infer<typeof keySchema>;
  try {
    const verifier = credential(
      env.TENANCY_DOTLOCKER_SERVICE_TOKEN,
      env.TENANCY_APPLICATION_TOKEN,
      env.TENANCY_SERVICE_TOKEN,
    );
    const signal = AbortSignal.timeout(8000);
    const response = await (options.fetcher ?? fetch)(
      tenancyOrigin(env) + "/v1/service/dotlocker/keys/verify",
      {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        signal,
        headers: {
          authorization: `Bearer ${verifier}`,
          "x-tenancy-service": "dotlocker",
          "content-type": "application/json",
        },
        body: JSON.stringify({ token }),
      },
    );
    if (response.status !== 200 && response.status !== 401) {
      await response.body?.cancel();
      throw Error();
    }
    const payload = await authorityJson(response, signal, 32768);
    if (response.status === 401) {
      if (z.object({ error: z.literal("TENANCY_API_KEY_INVALID") }).safeParse(payload).success)
        throw new MachineError(401, "DOTLOCKER_INVALID_TENANCY_KEY");
      throw Error();
    }
    const parsed = z.object({ ...scopeFields, key: keySchema }).safeParse(payload);
    if (!parsed.success || parsed.data.key.expiresAt <= Date.now())
      throw new MachineError(401, "DOTLOCKER_INVALID_TENANCY_KEY");
    key = parsed.data.key;
  } catch (error) {
    if (error instanceof MachineError) throw error;
    throw new MachineError(503, "DOTLOCKER_VERIFIER_UNAVAILABLE");
  }
  try {
    const policies = policySchema.parse(JSON.parse(env.DOTLOCKER_TENANCY_KEY_POLICIES ?? "[]"));
    const matches = policies.filter((policy) => policy.keyId === key.id);
    if (matches.length !== 1) throw Error();
    const policy = matches[0]!;
    const { organizations, projects } = tenancyBindings(env);
    if (
      policy.organizationId !== key.owner.organizationId ||
      policy.projectId !== key.owner.projectId ||
      organizations.get(policy.org) !== key.owner.organizationId ||
      projects.get(`${policy.org}/${policy.repo}`) !== key.owner.projectId
    )
      throw Error();
    validateScopes(policy.scopes, policy.org);
    if (!policy.scopes.every((scope) => scope.path.startsWith(`${policy.org}/${policy.repo}/`)))
      throw Error();
    const record: TokenRecord = {
      id: `tenancy:${key.id}`,
      org: policy.org,
      scopes: policy.scopes,
      label: "Tenancy project key",
      createdAt: 0,
      expiresAt: key.expiresAt,
      revokedAt: null,
      userEmail: null,
      service: null,
    };
    return { key, record, binding: { org: policy.org, repo: policy.repo } };
  } catch {
    throw new MachineError(403, "DOTLOCKER_MACHINE_BINDING_REQUIRED");
  }
}
