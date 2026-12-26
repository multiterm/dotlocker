import { InvalidPathError } from "./errors.js";

const privateName =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?\.keys?(?:[.-][^/]*)?|\.env\.keys[^/]*|\.locker(?:\.local)?\.json|\.pluto(?:\.local)?\.json|\.npmrc|\.netrc|id_(?:rsa|ecdsa|ed25519)[^/]*|[^/]*\.(?:pem|key|p12|pfx|jks))(?:\/|$)/i;
const privateMaterial =
  /-----BEGIN [^\r\n]*PRIVATE KEY-----|(?:ENVX|DOTENV)_PRIVATE_KEY|(?:DOTLOCKER|PLUTO)_TOKEN\s*[=:]/i;
const sensitiveAssignment =
  /(?:^|[\s,{"'])(?:[\w.-]*(?:PASSWORD|PASSWD|SECRET|TOKEN|PRIVATE_KEY|ACCESS_KEY|API_KEY|DATABASE_URL|CREDENTIALS?))\s*["']?\s*[:=]\s*["']?(?!encrypted:)/im;
const reservedVariable =
  /^(?:NODE_OPTIONS|NODE_PATH|NODE_ENV|PATH|HOME|LD_.*|DYLD_.*|(?:DOTLOCKER|PLUTO|ENVX|DOTENV|RUNE|SANDBLOCKS|TENANCY|KEYNAME)_.*)$/i;
const publicKey = /^(?:ENVX|DOTENV)_PUBLIC_KEY(?:_[A-Z0-9_]+)?$/;
const envelope = /^encrypted:[A-Za-z0-9+/]{128,}={0,2}$/;

function reject(reason: string): never {
  throw new InvalidPathError(reason, "");
}

export function assertSafeName(path: string): void {
  if (privateName.test(path)) reject("private key or credential files are not transferable");
  if (
    /(?:^|\/)(?:\.worktrees|\.git|\.sandblocks|\.pluto-objects|\.dotlocker-receipts|\.dotlocker-stage-[^/]*)(?:\/|$)/i.test(
      path,
    )
  )
    reject("reserved local path");
}
export function isEnvironmentFile(path: string): boolean {
  return /(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]+\.env)$/i.test(path);
}
export function shareableName(path: string): boolean {
  return (
    !isEnvironmentFile(path) &&
    !privateName.test(path) &&
    !path.split("/").some((p) => p.startsWith("."))
  );
}

/** Structural policy only. Decryption and authenticity checks belong to EnvX. */
export function encryptedNames(text: string): string[] {
  const names = new Set<string>();
  let count = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match =
      /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(["']?)([^\s"'#]+)\2(?:\s+#.*)?$/.exec(line);
    if (!match || names.has(match[1])) reject("invalid or duplicate encrypted assignment");
    const [, name, , value] = match;
    names.add(name);
    if (publicKey.test(name)) {
      if (!/^(?:0[23][0-9a-f]{64}|04[0-9a-f]{128})$/i.test(value))
        reject("invalid public key header");
      continue;
    }
    if (reservedVariable.test(name)) reject("platform overrides are not permitted");
    if (!envelope.test(value) || (value.length - 10) % 4 !== 0)
      reject("plaintext or malformed ciphertext assignment");
    count++;
  }
  if (!count) reject("empty encrypted configuration");
  return [...names].filter((name) => !publicKey.test(name)).sort();
}

/** Applies even to pathless object uploads; never put the offending bytes into an error. */
export function validatePayload(path: string | null, bytes: Uint8Array, managed = false): void {
  if (path !== null) assertSafeName(path);
  if (bytes.byteLength > 256 * 1024) reject("file exceeds transfer limit");
  const text = new TextDecoder().decode(bytes);
  if (privateMaterial.test(text)) reject("private key or transport credential detected");
  if (managed && path !== ".env") reject("managed runtime requires exactly .env");
  if (
    managed ||
    (path !== null && isEnvironmentFile(path)) ||
    /(?:^|\n)\s*(?:export\s+)?[A-Za-z_]\w*\s*=/.test(text) ||
    text.includes("encrypted:")
  ) {
    if (text.includes("\ufffd") || text.includes("\0"))
      reject("invalid encrypted configuration encoding");
    encryptedNames(text);
  } else if (sensitiveAssignment.test(text) || /:\/\/[^/\s:]+:[^/\s@]+@/.test(text))
    reject("plaintext secret detected");
}
