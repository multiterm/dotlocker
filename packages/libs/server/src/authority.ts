import { ForbiddenError, isValidOrgName, isValidSegment, PlutoError } from "@dotlocker/shared";
import { z } from "zod";

export const applicationId = "dotlocker";
export const authorityId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9:_-]+$/);
// Some verifier responses omit a target. Never silently discard a contradictory one.
export const targetFields = {
  application: z.literal(applicationId).optional(),
  audience: z.literal(applicationId).optional(),
  aud: z.literal(applicationId).optional(),
};
export const scopeFields = {
  ...targetFields,
  scope: z.literal("application").optional(),
};

export function unavailable(): never {
  throw new PlutoError("PLUTO_SERVER_UNREACHABLE", "Identity authority unavailable", 503);
}

// Never construct a destination from configuration or caller input. Treat an
// obsolete override as a configuration error, not an invitation to send proof.
export function tenancyOrigin(env: NodeJS.ProcessEnv) {
  const origin = "https://tenancy.keyname.dev";
  if (env.TENANCY_API_URL !== undefined && ![origin, `${origin}/`].includes(env.TENANCY_API_URL))
    unavailable();
  return origin;
}

export function credential(value: string | undefined, ...other: (string | undefined)[]) {
  if (
    !value ||
    !/^[\x21-\x7e]{32,4096}$/.test(value) ||
    /^(tnk_|plt_)/.test(value) ||
    other.includes(value)
  )
    unavailable();
  return value;
}

function bindings(raw: string | undefined, valid: (name: string) => boolean) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? "{}");
  } catch {
    unavailable();
  }
  const result = z.record(z.string(), authorityId).safeParse(parsed);
  if (!result.success) unavailable();
  const entries = Object.entries(result.data);
  if (
    entries.some(([name]) => !valid(name)) ||
    new Set(Object.values(result.data)).size !== entries.length
  )
    unavailable();
  return new Map(entries);
}

export function tenancyBindings(env: NodeJS.ProcessEnv) {
  const organizations = bindings(env.DOTLOCKER_TENANCY_ORGANIZATIONS, isValidOrgName);
  const projects = bindings(env.DOTLOCKER_TENANCY_PROJECTS, (path) => {
    const [org, repo, extra] = path.split("/");
    return extra === undefined && organizations.has(org) && isValidSegment(repo);
  });
  return { organizations, projects };
}

// Keep authority error bodies and upstream exceptions out of logs, responses
// and receipts. Bound decoded bytes even when Content-Length is absent.
export async function authorityJson(response: Response, signal: AbortSignal, max = 512 * 1024) {
  const reader = response.body?.getReader();
  if (!reader) unavailable();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const parts: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > max) unavailable();
      parts.push(part.value);
    }
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)),
    ) as unknown;
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function requestAuthority(url: string, init: RequestInit, fetcher: typeof fetch) {
  const signal = AbortSignal.timeout(10_000);
  try {
    const response = await fetcher(url, { ...init, redirect: "error", cache: "no-store", signal });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw new ForbiddenError();
      unavailable();
    }
    return await authorityJson(response, signal);
  } catch (error) {
    if (error instanceof ForbiddenError) throw error;
    unavailable();
  }
}
