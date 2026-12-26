// #region -- File store ------------------------------------

import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  readdirSync,
  existsSync,
  rmSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { lstat, opendir } from "node:fs/promises";
import type { BlobInfo } from "./retention.js";
import { createHash, randomBytes } from "node:crypto";
import { normalizePath } from "@dotlocker/shared";
import { NotFoundError, PayloadTooLargeError } from "@dotlocker/shared";

export interface FileStoreOptions {
  readonly root: string;
  readonly maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

export class FileStore {
  readonly #root: string;
  readonly #maxBytes: number;

  constructor(opts: FileStoreOptions) {
    this.#root = opts.root;
    this.#maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    this.ready();
  }

  ready(): void {
    if (!lstatSync(this.#root).isDirectory()) throw new Error("Storage root unavailable");
    accessSync(this.#root, constants.R_OK | constants.W_OK | constants.X_OK);
  }

  // Only accept normalized paths or internal digest components. Do not follow an
  // existing link, including a dangling leaf or a link into another namespace.
  #path(relative: string): string {
    let current = this.#root;
    if (!lstatSync(current).isDirectory()) throw new Error("Storage root unavailable");
    for (const segment of relative.split("/")) {
      current = join(current, segment);
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new NotFoundError("Storage path unavailable");
    }
    return current;
  }

  read(storagePath: string): Buffer {
    const n = normalizePath(storagePath);
    const abs = this.#path(n.joined);
    try {
      const s = lstatSync(abs);
      if (!s.isFile()) throw new NotFoundError(`'${n.joined}' not found`);
      return readFileSync(abs);
    } catch (err: unknown) {
      if (isENOENT(err)) throw new NotFoundError(`'${n.joined}' not found`);
      throw err;
    }
  }

  exists(storagePath: string): boolean {
    const n = normalizePath(storagePath);
    return lstatSync(this.#path(n.joined), { throwIfNoEntry: false })?.isFile() ?? false;
  }

  write(storagePath: string, body: Buffer): void {
    if (body.length > this.#maxBytes) {
      throw new PayloadTooLargeError(`payload exceeds ${this.#maxBytes} bytes`, this.#maxBytes);
    }
    const n = normalizePath(storagePath);
    this.#atomicWrite(this.#path(n.joined), body);
  }

  writeBlob(body: Buffer): string {
    if (body.length > this.#maxBytes)
      throw new PayloadTooLargeError(`payload exceeds ${this.#maxBytes} bytes`, this.#maxBytes);
    const sha256 = createHash("sha256").update(body).digest("hex");
    const abs = this.#path(`.pluto-objects/${sha256.slice(0, 2)}/${sha256.slice(2)}`);
    if (!existsSync(abs)) this.#atomicWrite(abs, body);
    return sha256;
  }

  inventory() {
    return filesystemInventory(this.#root);
  }

  readBlob(sha256: string): Buffer {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new NotFoundError("invalid blob hash");
    try {
      return readFileSync(this.#path(`.pluto-objects/${sha256.slice(0, 2)}/${sha256.slice(2)}`));
    } catch (err: unknown) {
      if (isENOENT(err)) throw new NotFoundError(`blob '${sha256}' not found`);
      throw err;
    }
  }

  #atomicWrite(abs: string, body: Buffer): void {
    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    const tmp = `${abs}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(tmp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, body);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, abs);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  delete(storagePath: string): void {
    const n = normalizePath(storagePath);
    try {
      const file = this.#path(n.joined);
      unlinkSync(file);
      // Remove only empty parents below the runtime. Never recursively delete
      // a tree or remove a namespace; siblings may still be in use.
      let parent = dirname(file);
      for (let depth = n.segments.length - 1; depth > 3; depth--) {
        try {
          rmdirSync(parent);
        } catch (error) {
          if (
            ["ENOTEMPTY", "EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")
          )
            break;
          throw error;
        }
        parent = dirname(parent);
      }
    } catch (err: unknown) {
      if (isENOENT(err)) throw new NotFoundError(`'${n.joined}' not found`);
      throw err;
    }
  }

  list(prefix: string): readonly string[] {
    const n = normalizePath(`${prefix}/_`);
    const prefixParts = n.segments.slice(0, -1);
    const base = this.#path(prefixParts.join("/"));
    if (!lstatSync(base, { throwIfNoEntry: false })) return [];
    const out: string[] = [];
    walk(prefixParts.join("/"), base, out);
    return out.sort();
  }

  listOrg(org: string): readonly string[] {
    if (normalizePath(`${org}/_`).org !== org) throw new NotFoundError("Invalid organization");
    return this.list(org);
  }
}

// Inspect only canonical digest directories, never projections or file bytes.
// A concurrent atomic write or a malformed tree invalidates the whole preview.
export async function* filesystemInventory(root: string): AsyncIterable<BlobInfo> {
  const invalid = () => new Error("Incomplete filesystem inventory");
  if (!(await lstat(root)).isDirectory()) throw invalid();
  const objects = join(root, ".pluto-objects");
  try {
    if (!(await lstat(objects)).isDirectory()) throw invalid();
  } catch (error) {
    if (isENOENT(error)) return;
    throw error;
  }
  for await (const prefix of await opendir(objects)) {
    if (!prefix.isDirectory() || !/^[0-9a-f]{2}$/.test(prefix.name)) throw invalid();
    const folder = join(objects, prefix.name);
    if (!(await lstat(folder)).isDirectory()) throw invalid();
    for await (const leaf of await opendir(folder)) {
      if (!leaf.isFile() || !/^[0-9a-f]{62}$/.test(leaf.name)) throw invalid();
      const stat = await lstat(join(folder, leaf.name));
      if (!stat.isFile() || stat.nlink !== 1) throw invalid();
      yield {
        sha256: prefix.name + leaf.name,
        bytes: stat.size,
        modifiedAt: Math.ceil(stat.mtimeMs),
      };
    }
  }
}

function isENOENT(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "ENOENT";
}

function walk(prefix: string, dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.toLowerCase() === ".worktrees" || (!entry.isDirectory() && !entry.isFile()))
      throw new Error("Incomplete filesystem inventory");
    const path = normalizePath(`${prefix}/${entry.name}`).joined;
    if (entry.isDirectory()) walk(path, join(dir, entry.name), out);
    else out.push(path);
  }
}

// #endregion ------------------------------------------------
