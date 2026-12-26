import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import {
  ConfigError,
  preparationSchema,
  runningSchema,
  runtimePrefix,
  runtimeScopeSchema,
} from "@dotlocker/shared";
import type { ReleaseEvidenceReader } from "./release-policy.js";

// Public observer keys only, never EnvX material. Canonical encoding also
// prevents aliases when checking that signer roles are disjoint.
const encoded = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .refine((value) => Buffer.from(value, "base64url").toString("base64url") === value);
const rules = z
  .array(
    z.strictObject({
      ...runtimeScopeSchema.shape,
      file: z
        .string()
        .max(4096)
        .refine((path) => isAbsolute(path) && resolve(path) === path && !path.includes("\0")),
      preparationKey: encoded.length(43),
      runningKey: encoded.length(43),
    }),
  )
  .max(1000);
const envelope = z.strictObject({ payload: encoded.max(4096), signature: encoded.length(86) });
const pair = z.strictObject({ prepared: z.unknown().optional(), running: z.unknown().optional() });
const limit = 16 * 1024;

function publicKey(x: string) {
  return createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x } });
}
function authenticated(
  namespace: string,
  role: "prepared" | "running",
  key: KeyObject,
  raw: unknown,
) {
  const packet = envelope.safeParse(raw).data;
  if (!packet) return null;
  try {
    const message = Buffer.from(`dotlocker-release-v1:${role}:${packet.payload}`);
    if (!verify(null, message, key, Buffer.from(packet.signature, "base64url"))) return null;
    const text = new TextDecoder("utf8", { fatal: true }).decode(
      Buffer.from(packet.payload, "base64url"),
    );
    const record = (role === "prepared" ? preparationSchema : runningSchema).parse(
      JSON.parse(text),
    );
    return runtimePrefix(record) === namespace ? record : null;
  } catch {
    return null;
  }
}

// The trusted collector atomically replaces one regular file on a read-only
// mount. Never follow a caller-selected path, open a FIFO for blocking I/O,
// fetch a URL, or cache the last successful reading after a failed refresh.
async function readPair(path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) return null;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || !stat.size || stat.size > limit)
      return null;
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    signal.throwIfAborted();
    if (bytesRead !== stat.size) return null;
    return pair.parse(JSON.parse(buffer.toString("utf8", 0, bytesRead)));
  } finally {
    await handle.close();
  }
}

/** Optional, verification-only adapter. readEvidence additionally matches both
 * observations against the caller's authorized immutable snapshot history. */
export function signedReleaseEvidence(
  config: string | undefined,
): ReleaseEvidenceReader | undefined {
  if (config === undefined) return undefined;
  const bindings = new Map<string, { file: string; prepared: KeyObject; running: KeyObject }>();
  try {
    const entries = rules.parse(JSON.parse(config));
    const preparationKeys = new Set(entries.map((entry) => entry.preparationKey));
    for (const entry of entries) {
      const namespace = runtimePrefix(entry);
      if (bindings.has(namespace) || preparationKeys.has(entry.runningKey)) throw new Error();
      bindings.set(namespace, {
        file: entry.file,
        prepared: publicKey(entry.preparationKey),
        running: publicKey(entry.runningKey),
      });
    }
  } catch {
    throw new ConfigError("PLUTO_CONFIG_INVALID", "Invalid release observer configuration");
  }
  return async (scope, signal) => {
    const namespace = runtimePrefix(scope);
    const binding = bindings.get(namespace);
    if (!binding) return null;
    try {
      const current = await readPair(binding.file, signal);
      if (!current) return null;
      return {
        prepared: authenticated(namespace, "prepared", binding.prepared, current.prepared),
        running: authenticated(namespace, "running", binding.running, current.running),
      };
    } catch {
      return null;
    }
  };
}
