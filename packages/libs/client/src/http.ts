// #region -- Pluto client HTTP wrapper ---------------------

import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  PlutoError,
  UnauthorizedError,
  normalizePath,
  runtimePrefix,
  canonicalFiles,
  isDigest,
  validatePayload,
  InvalidPathError,
  assertNamespace,
  commitResultSchema,
  commitSchema,
  errorSchema,
  headSchema,
  releaseHistory,
  parseContract,
  resolutionSchema,
  type RuntimeVersion,
  type RuntimeVersionFile,
} from "@dotlocker/shared";
export type { RuntimeVersion, RuntimeVersionFile } from "@dotlocker/shared";

export interface ClientCredentials {
  readonly server: string;
  readonly token: string;
}

export interface ResolveResponse {
  readonly files: readonly string[];
}

export function safeServer(value: string) {
  let server: URL;
  try {
    server = new URL(value);
  } catch {
    throw new InvalidPathError("invalid server URL", "");
  }
  if (
    server.username ||
    server.password ||
    server.search ||
    server.hash ||
    (server.protocol !== "https:" &&
      !(
        server.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(server.hostname)
      ))
  )
    throw new InvalidPathError("unsafe server URL", "");
  return server.toString().replace(/\/$/, "");
}

export interface LoginResponse {
  readonly token: string;
  readonly tokenId: string;
  readonly expiresAt: number;
  readonly user?: unknown;
  readonly userEmail?: string;
  readonly grants: readonly unknown[];
}

export class PlutoClient {
  readonly #server: string;
  readonly #token: string;

  constructor(creds: ClientCredentials) {
    this.#server = safeServer(creds.server);
    this.#token = creds.token;
  }

  async health(): Promise<{ ok: boolean; version: string }> {
    const url = `${this.#server}/v1/health`;
    const r = await fetch(url, { redirect: "error" });
    await this.#assertOk(r, url);
    const status = await r.json();
    if (typeof status?.ok !== "boolean" || typeof status.version !== "string")
      throw new ConflictError("invalid health response");
    return { ok: status.ok, version: status.version };
  }

  async resolve(
    org: string,
    repo: string,
    runtime?: string | null,
    view?: "published" | "draft",
  ): Promise<ResolveResponse> {
    runtimePrefix({ org, repo, runtime: runtime ?? "_" });
    const suffix = runtime ? `/${runtime}` : "";
    const url = new URL(`${this.#server}/v1/resolve/${org}/${repo}${suffix}`);
    if (view) url.searchParams.set("view", view);
    const r = await fetch(url, { headers: this.#authHeaders(), redirect: "error" });
    await this.#assertOk(r, url.toString());
    const resolved = parseContract(resolutionSchema, await r.json());
    const prefix = `${org}/${repo}${suffix}/`;
    if (resolved.files.some((path) => !path.startsWith(prefix)))
      throw new ConflictError("unexpected resolution namespace");
    return resolved;
  }

  async login(email: string, password: string, org: string, totp?: string): Promise<LoginResponse> {
    const url = `${this.#server}/v1/auth/login`;
    const r = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password, org, ...(totp ? { totp } : {}) }),
    });
    await this.#assertOk(r, url);
    return (await r.json()) as LoginResponse;
  }

  async getFile(storagePath: string, version?: string, maxBytes = 256 * 1024): Promise<Buffer> {
    if (version !== undefined && !isDigest(version))
      throw new InvalidPathError("invalid version", "");
    const url = `${this.#server}/v1/files/${normalizePath(storagePath).joined}${version ? `?version=${version}` : ""}`;
    const r = await fetch(url, { headers: this.#authHeaders(), redirect: "error" });
    await this.#assertOk(r, url);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = r.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > maxBytes) {
        await reader.cancel();
        throw new ConflictError("download exceeds declared size");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  async putFile(storagePath: string, body: Buffer): Promise<void> {
    const url = `${this.#server}/v1/files/${normalizePath(storagePath).joined}`;
    validatePayload(storagePath, body);
    const r = await fetch(url, {
      redirect: "error",
      method: "PUT",
      headers: {
        ...this.#authHeaders(),
        "content-type": "application/octet-stream",
      },
      body: new Uint8Array(body),
    });
    await this.#assertOk(r, url);
  }

  async putRuntimeObject(
    org: string,
    repo: string,
    runtime: string,
    sha256: string,
    body: Buffer,
  ): Promise<void> {
    if (!isDigest(sha256)) throw new InvalidPathError("invalid digest", "");
    validatePayload(null, body);
    const url = `${this.#server}/v1/runtimes/${runtimePrefix({ org, repo, runtime })}/objects/${sha256}`;
    const r = await fetch(url, {
      method: "PUT",
      redirect: "error",
      headers: { ...this.#authHeaders(), "content-type": "application/octet-stream" },
      body: new Uint8Array(body),
    });
    await this.#assertOk(r, url);
  }

  async runtimeHead(org: string, repo: string, runtime: string): Promise<RuntimeVersion | null> {
    const url = `${this.#server}/v1/runtimes/${runtimePrefix({ org, repo, runtime })}/head`;
    const r = await fetch(url, { headers: this.#authHeaders(), redirect: "error" });
    await this.#assertOk(r, url);
    const { version } = parseContract(headSchema, await r.json());
    if (version) assertNamespace({ org, repo, runtime }, version);
    return version;
  }

  async commitRuntime(
    org: string,
    repo: string,
    runtime: string,
    files: readonly RuntimeVersionFile[],
    expectedParentHash: string | null,
    restoredFrom?: string,
  ): Promise<{ created: boolean; version: RuntimeVersion }> {
    if (expectedParentHash !== null && !isDigest(expectedParentHash))
      throw new InvalidPathError("explicit parent required", "");
    const url = `${this.#server}/v1/runtimes/${runtimePrefix({ org, repo, runtime })}/versions`;
    const r = await fetch(url, {
      method: "POST",
      headers: { ...this.#authHeaders(), "content-type": "application/json" },
      body: JSON.stringify(
        parseContract(commitSchema, {
          files: canonicalFiles({ org, repo, runtime }, files),
          expectedParentHash,
          ...(restoredFrom !== undefined
            ? { source: "restore", restoredFrom }
            : { source: "upload" }),
        }),
      ),
      redirect: "error",
    });
    await this.#assertOk(r, url);
    const result = parseContract(commitResultSchema, await r.json());
    assertNamespace({ org, repo, runtime }, result.version);
    if ((result.created ? result.version.parentHash : result.version.hash) !== expectedParentHash)
      throw new ConflictError("unexpected committed parent");
    return result;
  }

  async runtimeVersions(
    org: string,
    repo: string,
    runtime: string,
  ): Promise<readonly RuntimeVersion[]> {
    return (await this.runtimeHistory(org, repo, runtime)).versions;
  }

  async runtimeHistory(org: string, repo: string, runtime: string) {
    const scope = { org, repo, runtime };
    const url = `${this.#server}/v1/runtimes/${runtimePrefix(scope)}/versions`;
    const r = await fetch(url, { headers: this.#authHeaders(), redirect: "error" });
    await this.#assertOk(r, url);
    return releaseHistory(scope, await r.json());
  }

  #authHeaders(): Record<string, string> {
    return { authorization: `Bearer ${this.#token}` };
  }

  async #assertOk(r: Response, url: string): Promise<void> {
    if (r.ok) return;
    let detail: string | undefined;
    try {
      const parsed = errorSchema.safeParse(await r.json());
      if (parsed.success) detail = parsed.data.error;
    } catch {
      // ignore
    }
    if (r.status === 401) {
      throw new UnauthorizedError();
    }
    if (r.status === 403) {
      throw new ForbiddenError(detail ?? `forbidden: ${url}`);
    }
    if (r.status === 404) {
      throw new NotFoundError(detail ?? `not found: ${url}`);
    }
    if (r.status === 409) {
      throw new ConflictError(detail ?? `conflict: ${url}`);
    }
    throw new PlutoError(
      "PLUTO_SERVER_UNREACHABLE",
      `request failed (${r.status}): ${detail ?? url}`,
      r.status,
    );
  }
}

// #endregion ------------------------------------------------
