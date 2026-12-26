import {
  accessNoticeSchema,
  accessRequestSchema,
  runtimeAccessSchema,
  storageReportSchema,
  type AccessRequest,
  assertNamespace,
  assertSafeName,
  canonicalFiles,
  commitResultSchema,
  commitSchema,
  errorSchema,
  fileListSchema,
  headSchema,
  releaseHistory,
  inventorySchema,
  isDigest,
  isValidOrgName,
  isValidSegment,
  normalizePath,
  parseContract,
  runtimePrefix,
  shareableName,
  validatePayload,
  type CommitRequest,
  type CredentialMetadata,
  type FileMetadata,
  type TokenScope,
  type RuntimeScope,
} from "@dotlocker/shared";
import { verifiedCredentials, verifiedIssuance, type KeyRequest } from "./credentials";
import { DotlockerApiError } from "./errors";
export type { RuntimeVersion, RuntimeVersionFile } from "@dotlocker/shared";
export type FileRecord = FileMetadata;
export type FileView = "draft" | "published";

export function canShareFile(file: FileRecord) {
  return (
    file.shareable === true &&
    file.managed === false &&
    !file.versionHash &&
    file.deletedAt == null &&
    shareableName(file.path)
  );
}

function match(digest: string) {
  if (!isDigest(digest)) throw new Error("Invalid reviewed digest.");
  return { "if-match": `"${digest}"` };
}

function filePath(path: string) {
  if (normalizePath(path).segments.length < 4) throw new Error("Select a runtime file.");
  return `/v1/files/${path}`;
}

export interface LoginResponse {
  expiresAt: number;
  org: string;
  orgs: string[];
  userEmail: string;
}
export interface GrantRecord {
  kind: "org" | "repo" | "runtime";
  email: string;
  org: string;
  repo: string | null;
  runtime: string | null;
  access: "read" | "write" | "admin";
  createdAt: number;
}

export interface AuditEntry {
  ts?: number;
  org: string;
  tokenId: string | null;
  action: string;
  path: string;
  status: number;
  ip: string | null;
  warning?: string | null;
}

export interface WebhookRecord {
  id: string;
  org: string;
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastDeliveredAt: number | null;
  lastStatus: number | null;
}

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  event: string;
  status: "pending" | "delivered" | "failed";
  responseStatus: number | null;
  error: string | null;
  createdAt: number;
  completedAt: number | null;
  attempts?: number;
  replayable?: boolean;
}

export type ApiKeyRecord = CredentialMetadata;

export interface MeResponse {
  authority?: "tenancy";
  subject?: string;
  token: {
    id: string;
    org: string;
    userEmail: string;
    service: null;
    scopes: TokenScope[];
    expiresAt: number | null;
  };
  identityEmail: string;
  orgs: string[];
  grants: GrantRecord[];
}

const jsonHeaders = { "content-type": "application/json" };

export class PlutoApi {
  constructor(
    readonly server: string,
    readonly token?: string,
    private readonly lifetime?: AbortSignal,
  ) {}

  // Retire even direct writes and downloads that are not owned by Query.
  private signal(request?: AbortSignal | null) {
    if (!this.lifetime) return request;
    return request ? AbortSignal.any([this.lifetime, request]) : this.lifetime;
  }

  private url(path: string): string {
    const url = new URL(path, this.server || location.origin);
    if (
      !url.pathname.startsWith("/v1/") ||
      (typeof window !== "undefined" && url.origin !== location.origin)
    )
      throw new Error("Use the signed-in server.");
    return url.href;
  }
  private async headers(json: boolean, proof = true): Promise<Record<string, string>> {
    let bearer = this.token;
    if (proof && !bearer && typeof window !== "undefined") {
      try {
        await window.Keyname.ready;
        bearer = (await window.Keyname.getAccessToken({ minValidityMs: 30_000 })) ?? undefined;
      } catch {
        throw new DotlockerApiError("PLUTO_KEYNAME_AUTH_FAILED");
      }
      if (!bearer) throw new DotlockerApiError("PLUTO_KEYNAME_AUTH_REQUIRED");
    }
    return {
      ...(json ? jsonHeaders : {}),
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    };
  }
  private async send(path: string, init: RequestInit, json: boolean) {
    const signal = this.signal(init.signal);
    signal?.throwIfAborted();
    const headers = await this.headers(
      json,
      path !== "/v1/auth/keyname/session" && path !== "/v1/auth/logout",
    );
    signal?.throwIfAborted();
    const res = await fetch(this.url(path), {
      ...init,
      signal,
      redirect: "error",
      cache: "no-store",
      headers: {
        ...headers,
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    signal?.throwIfAborted();
    return { res, signal };
  }
  async request<T>(path: string, init: RequestInit = {}, json = true): Promise<T> {
    const { res, signal } = await this.send(path, init, json);
    const ct = res.headers.get("content-type") || "";
    const body = ct.includes("json") ? await res.json() : await res.text();
    signal?.throwIfAborted();
    if (!res.ok) {
      const parsed = errorSchema.safeParse(body);
      throw new DotlockerApiError(
        parsed.success ? parsed.data.error : `DOTLOCKER_HTTP_${res.status}`,
        undefined,
        undefined,
        res.status,
      );
    }
    return body as T;
  }
  establishKeynameSession(accessToken: string): Promise<LoginResponse> {
    return this.request(
      "/v1/auth/keyname/session",
      {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}` },
      },
      false,
    );
  }
  switchOrg(org: string): Promise<MeResponse> {
    return this.request("/v1/auth/switch-org", { method: "POST", body: JSON.stringify({ org }) });
  }
  createOrganization(name: string): Promise<{ org: string }> {
    return this.request("/v1/orgs", { method: "POST", body: JSON.stringify({ name }) });
  }
  async logout(): Promise<void> {
    await this.request("/v1/auth/logout", { method: "POST" }, false);
  }
  me(signal?: AbortSignal): Promise<MeResponse> {
    return this.request("/v1/me", { signal }, false);
  }
  async files(org: string, repo?: string, runtime?: string, view?: FileView, signal?: AbortSignal) {
    if (
      !isValidOrgName(org) ||
      (repo !== undefined && !isValidSegment(repo)) ||
      (runtime !== undefined && (!repo || !isValidSegment(runtime)))
    )
      throw new Error("Invalid file scope.");
    const prefix = [org, repo, runtime].filter(Boolean).join("/");
    const result = parseContract(
      fileListSchema,
      await this.request(
        `/v1/files-meta/${prefix}${view ? `?view=${view}` : ""}`,
        { signal },
        false,
      ),
    );
    if (
      result.files.some(
        (f) =>
          !f.path.startsWith(prefix + "/") ||
          (view === "published" && !f.versionHash) ||
          (view === "draft" && f.versionHash),
      )
    )
      throw new Error("Unexpected file scope or revision.");
    if (result.files.some((f) => (f.publicUrl || f.shareable) && !canShareFile(f)))
      throw new Error("Unexpected public access for this file.");
    return result;
  }
  async inventory(org: string, signal?: AbortSignal) {
    if (!isValidOrgName(org)) throw new Error("Invalid organization.");
    const { runtimes } = parseContract(
      inventorySchema,
      await this.request(`/v1/runtimes/${org}`, { signal }, false),
    );
    if (runtimes.some((r) => r.org !== org)) throw new Error("Unexpected organization.");
    return runtimes;
  }
  async writePolicy(scope: RuntimeScope, signal?: AbortSignal) {
    const policy = await this.request<{ managed: boolean }>(
      `/v1/runtimes/${runtimePrefix(scope)}/write-policy`,
      { signal },
      false,
    );
    if (typeof policy?.managed !== "boolean") throw new Error("Could not verify upload policy.");
    return policy;
  }
  async upload(
    path: string,
    body: ArrayBuffer,
    expected: string | null,
    managed: boolean,
    signal?: AbortSignal,
  ) {
    const route = filePath(path);
    validatePayload(path.split("/").slice(3).join("/"), new Uint8Array(body), managed);
    await this.request(
      `${route}?view=draft`,
      {
        method: "PUT",
        signal,
        body,
        headers: {
          "content-type": "application/octet-stream",
          ...(expected === null ? { "if-none-match": "*" } : match(expected)),
        },
      },
      false,
    );
  }
  async download(file: FileRecord, view: FileView, signal?: AbortSignal): Promise<Blob> {
    const record = parseContract(fileListSchema, { files: [file] }).files[0];
    if ((view === "published") !== !!record.versionHash)
      throw new Error("Select the matching file revision.");
    const selector = record.versionHash ? `version=${record.versionHash}` : "view=draft";
    const { res: response, signal: active } = await this.send(
      `${filePath(record.path)}?${selector}`,
      { signal },
      false,
    );
    if (!response.ok)
      throw new DotlockerApiError(
        `DOTLOCKER_HTTP_${response.status}`,
        undefined,
        undefined,
        response.status,
      );
    const reader = response.body?.getReader();
    const bytes = new Uint8Array(record.size);
    let pos = 0;
    while (reader) {
      const { value, done } = await reader.read();
      active?.throwIfAborted();
      if (done) break;
      if (pos + value.length > bytes.length) {
        await reader.cancel();
        throw new DotlockerApiError("PLUTO_CONFLICT");
      }
      bytes.set(value, pos);
      pos += value.length;
    }
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    active?.throwIfAborted();
    if (pos !== record.size || hash !== record.sha256)
      throw new DotlockerApiError("PLUTO_CONFLICT");
    validatePayload(record.relPath, bytes, record.managed);
    return new Blob([bytes], { type: "application/octet-stream" });
  }
  async runtimeAccess(scope: RuntimeScope, signal?: AbortSignal) {
    const report = parseContract(
      runtimeAccessSchema,
      await this.request(`/v1/runtimes/${runtimePrefix(scope)}/access`, { signal }, false),
    );
    assertNamespace(scope, report);
    return report;
  }
  async requestAccess(scope: RuntimeScope, input: AccessRequest) {
    const notice = parseContract(
      accessNoticeSchema,
      await this.request(`/v1/runtimes/${runtimePrefix(scope)}/access-requests`, {
        method: "POST",
        body: JSON.stringify(parseContract(accessRequestSchema, input)),
      }),
    );
    assertNamespace(scope, notice);
    return notice;
  }
  async runtimeHead(scope: RuntimeScope, signal?: AbortSignal) {
    const { version } = parseContract(
      headSchema,
      await this.request(`/v1/runtimes/${runtimePrefix(scope)}/head`, { signal }, false),
    );
    if (version) assertNamespace(scope, version);
    return version;
  }
  async runtimeHistory(scope: RuntimeScope, signal?: AbortSignal) {
    return releaseHistory(
      scope,
      await this.request(`/v1/runtimes/${runtimePrefix(scope)}/versions`, { signal }, false),
    );
  }
  async commitRuntime(scope: RuntimeScope, review: CommitRequest) {
    const request = parseContract(commitSchema, review);
    if (request.source !== "draft" && request.source !== "restore")
      throw new Error("Review a draft or restore first.");
    const files = canonicalFiles(scope, request.files);
    for (const file of files) assertSafeName(file.path);
    const result = parseContract(
      commitResultSchema,
      await this.request(`/v1/runtimes/${runtimePrefix(scope)}/versions`, {
        method: "POST",
        body: JSON.stringify({ ...request, files }),
      }),
    );
    assertNamespace(scope, result.version);
    if (
      (result.created ? result.version.parentHash : result.version.hash) !==
      review.expectedParentHash
    )
      throw new DotlockerApiError("PLUTO_CONFLICT");
    return result;
  }
  async repairProjection(scope: RuntimeScope, hash: string) {
    if (!isDigest(hash)) throw new Error("Select a revision.");
    return this.request(`/v1/runtimes/${runtimePrefix(scope)}/projection`, {
      method: "POST",
      body: JSON.stringify({ hash }),
    });
  }
  async deleteFile(file: FileRecord, signal?: AbortSignal): Promise<void> {
    if (file.versionHash) throw new Error("Published files are immutable.");
    await this.request(
      `${filePath(file.path)}?view=draft`,
      { method: "DELETE", headers: match(file.sha256), signal },
      false,
    );
  }
  publishFile(
    file: FileRecord,
    signal?: AbortSignal,
  ): Promise<{ id: string; path: string; url: string }> {
    if (!canShareFile(file)) throw new Error("This file is private.");
    return this.request("/v1/public-files", {
      method: "POST",
      signal,
      body: JSON.stringify({ path: file.path, sha256: file.sha256 }),
    });
  }
  async unpublishFile(path: string, signal?: AbortSignal): Promise<void> {
    await this.request("/v1/public-files", {
      method: "DELETE",
      signal,
      body: JSON.stringify({ path }),
    });
  }
  grants(org: string): Promise<{ grants: GrantRecord[] }> {
    return this.request(`/v1/grants/${org}`, {}, false);
  }
  async revokeGrant(grant: Pick<GrantRecord, "email" | "org" | "repo" | "runtime">): Promise<void> {
    await this.request("/v1/grants", { method: "DELETE", body: JSON.stringify(grant) });
  }
  async storageStatus(org: string, signal?: AbortSignal) {
    const report = parseContract(
      storageReportSchema,
      await this.request("/v1/operations/storage", { signal }, false),
    );
    if (report.org !== org) throw new Error("Unexpected organization.");
    return report;
  }
  audit(org: string, limit = 100, signal?: AbortSignal): Promise<{ audit: AuditEntry[] }> {
    return this.request(`/v1/audit/${org}?limit=${limit}`, { signal }, false);
  }
  webhooks(signal?: AbortSignal): Promise<{ webhooks: WebhookRecord[] }> {
    return this.request("/v1/webhooks", { signal }, false);
  }
  createWebhook(input: {
    name: string;
    url: string;
    events: string[];
  }): Promise<{ webhook: WebhookRecord; secret: string }> {
    return this.request("/v1/webhooks", { method: "POST", body: JSON.stringify(input) });
  }
  updateWebhook(
    id: string,
    patch: Partial<Pick<WebhookRecord, "name" | "url" | "events" | "enabled">>,
  ): Promise<{ webhook: WebhookRecord }> {
    return this.request(`/v1/webhooks/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }
  async deleteWebhook(id: string): Promise<void> {
    await this.request(`/v1/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" }, false);
  }
  webhookDeliveries(id: string, signal?: AbortSignal): Promise<{ deliveries: WebhookDelivery[] }> {
    return this.request(`/v1/webhooks/${encodeURIComponent(id)}/deliveries`, { signal }, false);
  }
  async replayWebhook(id: string, delivery: string): Promise<void> {
    await this.request(
      `/v1/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(delivery)}/replay`,
      { method: "POST" },
      false,
    );
  }
  async tokens(me: MeResponse | null, signal?: AbortSignal) {
    if (!me?.token.userEmail || !isValidOrgName(me.token.org))
      throw new Error("Select a signed-in organization.");
    return verifiedCredentials(me, await this.request("/v1/tokens", { signal }, false));
  }
  async createToken(me: MeResponse, input: KeyRequest) {
    if (me.authority || !me.token.userEmail) throw new Error("Standalone session required.");
    const result = await this.request<{ token: unknown; record: unknown }>("/v1/tokens", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return verifiedIssuance(me, input, result);
  }
  async updateToken(id: string, scopes: TokenScope[], confirmBroadWrite = false): Promise<void> {
    await this.request(`/v1/tokens/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ scopes, confirmBroadWrite }),
    });
  }
  async revokeToken(id: string): Promise<void> {
    await this.request(`/v1/tokens/${encodeURIComponent(id)}`, { method: "DELETE" }, false);
  }
  async createUser(input: { org: string; email: string }): Promise<void> {
    const result = await this.request<{ user?: { email?: string } }>("/v1/users", {
      method: "POST",
      body: JSON.stringify(input),
    });
    if (result.user?.email !== input.email.toLowerCase()) throw new Error("Unexpected user.");
  }
  grant(input: Record<string, unknown> & { runtime?: string }): Promise<unknown> {
    return this.request(input.runtime ? "/v1/grants/runtime" : "/v1/grants/repo", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }
}
