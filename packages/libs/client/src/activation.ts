import {
  constants,
  chmodSync,
  closeSync,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import {
  activationReceiptSchema,
  assertSafeName,
  ConfigError,
  isDigest,
  parseContract,
  runtimePrefix,
  validatePayload,
  encryptedNames,
  type RuntimeVersionFile,
} from "@dotlocker/shared";
import type { ResolvedFramework } from "./config.js";

export type PreparedFile = RuntimeVersionFile & { readonly body: Buffer };
export type Mode = "pull" | "sync" | "stage";
const details = "locker-details.json";
const receipts = ".dotlocker-receipts";
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const directory = (path: string) => mkdirSync(path, { recursive: true, mode: 0o700 });
function reject(message: string): never {
  throw new ConfigError("PLUTO_CONFIG_INVALID", message);
}

/** Refuse a symlink in any user-controlled component, including dangling links. */
function checkDirectory(path: string) {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split(sep)) {
    current = join(current, part);
    // macOS supplies these system aliases for the temporary filesystem.
    if (process.platform === "darwin" && ["/tmp", "/var"].includes(current)) continue;
    const entry = stat(current);
    if (entry && !entry.isDirectory()) reject("unsafe directory or symbolic link");
    if ([".git", ".worktrees", ".sandblocks"].includes(part.toLowerCase()))
      reject("reserved directory");
  }
}

export function listLocalFiles(
  root: string,
  mode: "source" | "existing" | "managed" = "source",
): string[] {
  checkDirectory(root);
  const files: string[] = [];
  function walk(dir: string, depth: number) {
    if (depth > 32) reject("directory nesting exceeds limit");
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const path = relative(root, abs).split(sep).join("/");
      if (
        mode === "source" &&
        [details, "dotlocker-details.json", receipts, ".worktrees"].includes(path) &&
        !entry.isSymbolicLink()
      )
        continue;
      if (mode === "managed" && path !== ".env") reject("unexpected file in managed runtime");
      assertSafeName(path);
      if (entry.isDirectory()) {
        if (mode === "managed") reject("unexpected directory in managed runtime");
        walk(abs, depth + 1);
      } else if (entry.isFile() && lstatSync(abs).nlink === 1) files.push(path);
      else reject("symbolic link, hard link or unsupported file");
      if (files.length > 4096) reject("too many local files");
    }
  }
  if (stat(root)) walk(root, 0);
  return files.sort();
}

export function localBytes(root: string, path: string): Buffer {
  const abs = join(root, path);
  checkDirectory(dirname(abs));
  const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || file.size > 256 * 1024)
      reject("invalid local file or size");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function runtimeTarget(r: ResolvedFramework, out?: string) {
  const workspace = r.workspace ?? process.cwd();
  const base = resolve(workspace, r.targetDir);
  const expected = r.managed ? join(base, r.runtime) : base;
  const target = out === undefined ? expected : resolve(workspace, out);
  const rel = relative(workspace, target);
  if (r.managed && (target !== expected || rel.startsWith(`..${sep}`) || isAbsolute(rel)))
    reject("managed output must be the selected workspace runtime directory");
  if (
    target === parse(target).root ||
    !rel ||
    rel === ".." ||
    relative(target, workspace).split(sep)[0] !== ".." ||
    target === process.cwd() ||
    relative(target, process.cwd()).split(sep)[0] !== ".."
  )
    reject("unsafe activation target");
  checkDirectory(target);
  return target;
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Consumer startup guard, not a statement that a process has loaded the file. */
export function preparedRuntime(r: ResolvedFramework, version: string) {
  if (!r.managed || !isDigest(version)) reject("managed startup requires a canonical version");
  const target = runtimeTarget(r);
  if (listLocalFiles(target, "managed").length !== 1) reject("missing prepared file");
  const record = join(dirname(target), receipts, `${r.runtime}.json`);
  for (const path of [target, join(target, ".env"), dirname(record), record]) {
    const info = stat(path);
    if (!info || info.isSymbolicLink() || (info.mode & 0o077) !== 0)
      reject("unsafe runtime permissions");
  }
  const receipt = parseContract(
    activationReceiptSchema,
    JSON.parse(localBytes(dirname(record), `${r.runtime}.json`).toString("utf8")),
  );
  const body = localBytes(target, ".env");
  if (
    runtimePrefix(receipt) !== runtimePrefix(r) ||
    receipt.mode !== "pull" ||
    receipt.versions[r.runtime] !== version ||
    receipt.fileCount !== 1 ||
    receipt.files[0].path !== ".env" ||
    receipt.files[0].bytes !== body.length ||
    receipt.files[0].sha256 !== digest(body)
  )
    reject("prepared version or receipt mismatch; repeat pinned preparation");
  validatePayload(".env", body, true);
  const names = encryptedNames(body.toString("utf8"));
  if (r.required?.some((name) => !names.includes(name))) reject("required variable missing");
  return {
    version,
    namespace: runtimePrefix(r),
    sha256: receipt.files[0].sha256,
    preparedAt: Date.parse(receipt.updatedAt),
    names,
    envx: {
      envFiles: [join(target, ".env")],
      environmentLayout: "directory" as const,
      workspaceRoot: r.workspace,
      autoDetect: false,
      cascade: false,
      override: false,
      expand: false,
      quiet: true,
      publicPrefixes: [],
      defaults: {},
      required: [...(r.required ?? [])],
    },
  };
}

// A previous receipt may retire only its own unchanged output, never local inputs.
function retiredFiles(
  r: ResolvedFramework,
  target: string,
  mode: Mode,
  existing: string[],
  next: Set<string>,
) {
  if (mode === "stage" || !existing.includes(details)) return;
  const parsed = activationReceiptSchema.safeParse(
    JSON.parse(localBytes(target, details).toString("utf8")),
  );
  if (
    !parsed.success ||
    parsed.data.mode !== mode ||
    parsed.data.org !== r.org ||
    parsed.data.repo !== r.repo ||
    (mode === "pull" && parsed.data.runtime !== r.runtime)
  )
    reject("activation directory belongs to another source");
  for (const file of parsed.data.files) {
    if (next.has(file.path) || !existing.includes(file.path)) continue;
    if (digest(localBytes(target, file.path)) !== file.sha256)
      reject("locally modified retired file");
    next.add(file.path);
  }
}

function put(path: string, body: Buffer | string) {
  directory(dirname(path));
  writeFileSync(path, body, { mode: 0o600, flag: "wx", flush: true });
}

/** No network I/O below this boundary. The staging directory shares the target filesystem. */
export function activate(
  r: ResolvedFramework,
  target: string,
  mode: Mode,
  files: readonly PreparedFile[],
  versions: Record<string, string>,
) {
  if (!files.length) reject("empty snapshot");
  const existing = listLocalFiles(target, r.managed ? "managed" : "existing");
  const parent = dirname(target);
  directory(parent);
  const updatedAt = new Date().toISOString();
  const receipt = {
    mode,
    org: r.org,
    repo: r.repo,
    runtime: r.runtime,
    versions,
    updatedAt,
    cloudGenerated: mode !== "stage",
    pulledAt: mode === "pull" ? updatedAt : null,
    syncedAt: mode === "sync" ? updatedAt : null,
    stagedAt: mode === "stage" ? updatedAt : null,
    fileCount: files.length,
    totalBytes: files.reduce((n, f) => n + f.size, 0),
    files: files.map(({ path, size, sha256 }) => ({ path, bytes: size, sha256 })),
  };
  const json = JSON.stringify(parseContract(activationReceiptSchema, receipt), null, 2) + "\n";
  const stage = mkdtempSync(join(parent, ".dotlocker-stage-"));
  const next = join(stage, "next");
  const backup = join(stage, "previous");
  let retain = false;
  try {
    for (const file of files) put(join(next, file.path), file.body);
    if (r.managed) {
      if (files.length !== 1 || files[0].path !== ".env")
        reject("managed activation requires only .env");
      const receiptDir = join(parent, receipts);
      checkDirectory(receiptDir);
      directory(receiptDir);
      const record = join(receiptDir, `${r.runtime}.json`);
      const prior = stat(record);
      if (prior && (!prior.isFile() || prior.nlink !== 1)) reject("unsafe receipt path");
      chmodSync(receiptDir, 0o700);
      put(join(stage, "receipt"), json);
      directory(target);
      chmodSync(target, 0o700);
      const active = join(target, ".env");
      // Do not hard-link the active file: a killed writer would leave nlink=2
      // and the next preparation would correctly refuse the active path.
      if (existing.length) put(backup, localBytes(target, ".env"));
      // One atomic rename: even process termination leaves either complete file.
      renameSync(join(next, ".env"), active);
      try {
        renameSync(join(stage, "receipt"), record);
      } catch (error) {
        retain = true;
        if (existing.length) renameSync(backup, active);
        else rmSync(active);
        retain = false;
        throw error;
      }
      return;
    }
    // Preserve unrelated local files (including stage's own source files).
    const replaced = new Set([...files.map((f) => f.path), details]);
    retiredFiles(r, target, mode, existing, replaced);
    for (const path of existing) {
      if (replaced.has(path)) continue;
      directory(dirname(join(next, path)));
      copyFileSync(join(target, path), join(next, path), constants.COPYFILE_EXCL);
    }
    put(join(next, details), json);
    if (stat(target)) renameSync(target, backup);
    try {
      renameSync(next, target);
    } catch (error) {
      if (stat(backup)) renameSync(backup, target);
      throw error;
    }
    rmSync(backup, { recursive: true, force: true });
  } finally {
    // If restoration itself failed, retain the last good directory for recovery.
    if (!retain && !stat(backup)?.isDirectory()) rmSync(stage, { recursive: true, force: true });
  }
}
