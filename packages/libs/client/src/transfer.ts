import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  assertSafeName,
  canonicalFiles,
  ConfigError,
  ConflictError,
  encryptedNames,
  isDigest,
  normalizePath,
  NotFoundError,
  resolveVersion,
  runtimePrefix,
  treePreimage,
  validatePayload,
  versionPreimage,
  type RuntimeScope,
  type RuntimeVersion,
  type RuntimeVersionFile,
} from "@dotlocker/shared";
import {
  activate,
  listLocalFiles,
  localBytes,
  runtimeTarget,
  type PreparedFile,
} from "./activation.js";
import type { ResolvedClient, ResolvedFramework } from "./config.js";
import { PlutoClient } from "./http.js";

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
function reject(message: string): never {
  throw new ConfigError("PLUTO_CONFIG_INVALID", message);
}

export function verifyManifest(scope: RuntimeScope, version: RuntimeVersion) {
  if (
    !version ||
    runtimePrefix(scope) !== runtimePrefix(version) ||
    !isDigest(version.hash) ||
    !isDigest(version.treeHash) ||
    version.shortHash !== version.hash.slice(0, 12) ||
    (version.parentHash !== null && !isDigest(version.parentHash))
  )
    reject("invalid version or namespace");
  const files = canonicalFiles(scope, version.files);
  for (const file of files) assertSafeName(file.path);
  const tree = sha(treePreimage(files));
  if (
    tree === version.treeHash &&
    sha(versionPreimage(scope, tree, version.parentHash)) === version.hash
  )
    return files;
  // Pre-v2 servers used locale order and a namespace-independent commit preimage.
  const legacyTree = sha(treePreimage([...files].sort((a, b) => a.path.localeCompare(b.path))));
  if (
    legacyTree !== version.treeHash ||
    sha(`runtime-version\0${legacyTree}\0${version.parentHash ?? ""}`) !== version.hash
  )
    reject("manifest digest mismatch");
  return files;
}

function validateSelection(r: ResolvedFramework, files: readonly RuntimeVersionFile[]) {
  if (!files.length) throw new NotFoundError("empty runtime snapshot");
  if (r.managed && (files.length !== 1 || files[0].path !== ".env"))
    reject("managed runtime requires only .env");
}
function validateFile(r: ResolvedFramework, path: string, body: Buffer) {
  validatePayload(path, body, r.managed);
  if (path === ".env" && r.required?.length) {
    const names = new Set(encryptedNames(body.toString("utf8")));
    const missing = r.required.filter((name) => !names.has(name));
    if (missing.length) reject(`missing required variables: ${missing.join(", ")}`);
  }
}

function mapping(r: ResolvedFramework, path: string) {
  const [first, ...parts] = path.split("/");
  if (first === r.runtime && parts.length) return { path: parts.join("/"), specific: true };
  if (parts.length === 0) {
    if (path.startsWith(`${r.runtime}.`))
      return { path: path.slice(r.runtime.length + 1), specific: true };
    if (path.endsWith(`.${r.runtime}`))
      return { path: path.slice(0, -r.runtime.length - 1), specific: true };
    if (r.runtimeNames.some((name) => path.startsWith(`${name}.`) || path.endsWith(`.${name}`)))
      return null;
  }
  if (r.runtimeNames.includes(first)) return null;
  return { path, specific: false };
}

/** Select and preflight the entire set before opening any upload or stage. */
export function prepareLocal(r: ResolvedFramework, dir?: string): PreparedFile[] {
  const root = resolve(r.workspace ?? process.cwd(), dir ?? r.targetDir);
  const candidates = new Map<string, { source: string; specific: boolean }>();
  for (const source of listLocalFiles(root)) {
    const candidate = mapping(r, source);
    if (!candidate) continue;
    const { path, specific } = candidate;
    if (r.managed && !specific && root !== runtimeTarget(r))
      reject("managed input must be runtime-specific");
    normalizePath(`${runtimePrefix(r)}/${path}`);
    assertSafeName(path);
    const previous = candidates.get(path);
    if (previous?.specific === specific) reject("runtime file collision");
    if (!previous?.specific) candidates.set(path, { source, specific });
  }
  let total = 0;
  const selected: PreparedFile[] = [];
  for (const [path, { source }] of candidates) {
    const body = localBytes(root, source);
    if ((total += body.length) > 32 * 1024 * 1024) reject("runtime transfer limit");
    validateFile(r, path, body);
    selected.push({ path, body, sha256: sha(body), size: body.length });
  }
  canonicalFiles(r, selected);
  validateSelection(r, selected);
  return selected.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function stageFiles(r: ResolvedFramework, dir?: string, out?: string) {
  const target = runtimeTarget(r, out);
  const files = prepareLocal(r, dir);
  activate(r, target, "stage", files, {});
  return { count: files.length };
}

export async function resolveRef(client: PlutoClient, r: RuntimeScope, ref: string) {
  const version = resolveVersion(await client.runtimeVersions(r.org, r.repo, r.runtime), ref);
  verifyManifest(r, version);
  return version;
}

async function download(client: PlutoClient, r: ResolvedClient, ref?: string) {
  const version =
    ref !== undefined
      ? await resolveRef(client, r, ref)
      : await client.runtimeHead(r.org, r.repo, r.runtime);
  if (!version) throw new NotFoundError("no published runtime version");
  const files = verifyManifest(r, version);
  validateSelection(r, files);
  const prepared: PreparedFile[] = [];
  for (const file of files) {
    const body = await client.getFile(`${runtimePrefix(r)}/${file.path}`, version.hash, file.size);
    if (body.length !== file.size || sha(body) !== file.sha256)
      throw new ConflictError("download digest or size mismatch");
    validateFile(r, file.path, body);
    prepared.push({ ...file, body });
  }
  return { hash: version.hash, prepared };
}

export async function pullFiles(r: ResolvedClient, out?: string, ref?: string) {
  const target = runtimeTarget(r, out);
  const { hash, prepared } = await download(new PlutoClient(r), r, ref);
  activate(r, target, "pull", prepared, { [r.runtime]: hash });
  return { hash, count: prepared.length };
}

export async function syncFiles(r: ResolvedClient, out?: string) {
  if (r.managed) return pullFiles(r, out);
  const target = runtimeTarget(r, out);
  const client = new PlutoClient(r);
  const listing = await client.resolve(r.org, r.repo, null, "published");
  const runtimes = new Set<string>();
  for (const path of listing.files) {
    const [org, repo, runtime, ...rest] = normalizePath(path).segments;
    if (
      org !== r.org ||
      repo !== r.repo ||
      !rest.length ||
      !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(runtime)
    )
      reject("invalid sync namespace");
    runtimes.add(runtime);
  }
  const all: PreparedFile[] = [];
  const versions: Record<string, string> = Object.create(null);
  let bytes = 0;
  for (const runtime of runtimes) {
    const { hash, prepared } = await download(client, { ...r, runtime });
    versions[runtime] = hash;
    for (const f of prepared) {
      if ((bytes += f.size) > 32 * 1024 * 1024 || all.length >= 1024) reject("sync transfer limit");
      all.push({ ...f, path: `${runtime}/${f.path}` });
    }
  }
  canonicalFiles(r, all);
  activate(r, target, "sync", all, versions);
  return { versions, count: all.length };
}

export async function pushFiles(r: ResolvedClient, dir?: string, expected?: string) {
  const files = prepareLocal(r, dir);
  const client = new PlutoClient(r);
  const head = await client.runtimeHead(r.org, r.repo, r.runtime);
  if (head) verifyManifest(r, head);
  const parent = head?.hash ?? null;
  if (expected !== undefined) {
    const reviewed =
      expected === "empty"
        ? null
        : isDigest(expected)
          ? expected
          : (await resolveRef(client, r, expected)).hash;
    if (parent !== reviewed) throw new ConflictError("reviewed parent changed");
  } else if (r.managed) reject("managed push requires --expected-version (hash or empty)");
  for (const f of files) await client.putRuntimeObject(r.org, r.repo, r.runtime, f.sha256, f.body);
  const result = await client.commitRuntime(
    r.org,
    r.repo,
    r.runtime,
    canonicalFiles(r, files),
    parent,
  );
  const committed = verifyManifest(r, result.version);
  if (treePreimage(committed) !== treePreimage(files))
    throw new ConflictError("published manifest mismatch");
  return { hash: result.version.hash, created: result.created, count: files.length };
}
