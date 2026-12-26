// #region -- HTTP layer (Fastify) --------------------------

import { readFileSync } from "node:fs";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { ConfigError, isValidOrgName, PlutoError, UnauthorizedError } from "@dotlocker/shared";
import { shareStore } from "./shares.js";
import { shareRoutes } from "./routes/shares.js";
import { runtimePolicy } from "./runtime-policy.js";
import { releasePolicy, type ReleaseEvidenceReader } from "./release-policy.js";
import {
  authorizedUntil,
  checkDeadline,
  coversRuntime,
  isSessionToken,
  type RequestToken,
} from "./authorization.js";
import { storageRoutes } from "./routes/storage.js";
import { accessibleOrgs, bindHuman, sessionInfo } from "./human-access.js";
import { runtimeRoutes } from "./routes/runtimes.js";
import { fileRoutes } from "./routes/files.js";
import { tokenRoutes } from "./routes/tokens.js";
import { type TokenRecord } from "./tokens.js";
import type { DB } from "./db.js";
import { FileStore } from "./files.js";
import { FilesystemObjectStore, type ObjectStore } from "./object-store.js";
import type { AuditAction } from "./audit.js";
import { operationsStore } from "./operations-store.js";
import { operationRoutes } from "./routes/operations.js";
import { serviceWarningForRequest } from "./services.js";
import { authMutations } from "./auth-mutations.js";
import { accessRoutes } from "./routes/access.js";
import { runtimeAccessRoutes } from "./routes/runtime-access.js";
import {
  PostgresMetadataStore,
  SqliteMetadataStore,
  type MetadataStore,
} from "./metadata-store.js";
import { postgresAuthStore, sqliteAuthStore, type AuthStore } from "./auth-store.js";
import { databaseUrl, openBackend } from "./db/backend.js";
import { healthRoutes } from "./routes/health.js";
import { legacyLoginRoutes } from "./routes/legacy-login.js";
import { webUiAssetPath, webUiHtml } from "./webui.js";
import { requiresTenancy, userAuthority } from "./tenancy.js";
import { MachineError, machineOperation, machineOperations, verifyMachine } from "./machine.js";

const MAX_BODY_BYTES = 256 * 1024;

export interface BuildServerOptions {
  readonly db?: DB;
  readonly sqlitePath?: string;
  readonly store: ObjectStore | FileStore;
  readonly metadataStore?: MetadataStore;
  readonly managedRuntimes?: readonly string[];
  readonly releaseEvidence?: ReleaseEvidenceReader;
  readonly version?: string;
  readonly rateLimit?: {
    readonly defaultsPerMinute?: number;
    readonly perOrg?: Record<string, number>;
  };
  readonly logger?: boolean;
  readonly authStore?: AuthStore;
}

// Augment FastifyRequest so handlers can read the auth context the hook set.
declare module "fastify" {
  interface FastifyRequest {
    token?: RequestToken;
    machine?: Awaited<ReturnType<typeof verifyMachine>>;
  }
}

export async function buildServer(opts: BuildServerOptions): Promise<FastifyInstance> {
  const { version = "dev" } = opts;
  const scoped = requiresTenancy();
  const policy = runtimePolicy(opts.managedRuntimes);
  const releases = releasePolicy();
  const store =
    opts.store instanceof FileStore ? new FilesystemObjectStore(opts.store) : opts.store;
  if (
    (databaseUrl() && (opts.authStore || opts.metadataStore)) ||
    opts.authStore?.kind === "postgres" ||
    opts.metadataStore instanceof PostgresMetadataStore
  )
    throw new ConfigError("PLUTO_CONFIG_INVALID", "Cannot mix persistence adapters");
  const { backend, close } = await openBackend(opts);
  const auth =
    opts.authStore ?? (backend.sql ? postgresAuthStore(backend.sql) : sqliteAuthStore(backend.db));
  const metadata =
    opts.metadataStore ??
    (backend.sql ? new PostgresMetadataStore(backend.sql) : new SqliteMetadataStore(backend.db));
  const operations = operationsStore(backend);
  const writes = authMutations(backend, opts.authStore);
  const event = (req: FastifyRequest, action: AuditAction, path: string, status: number) => ({
    authorizedUntil:
      req.token &&
      status < 400 &&
      !["GET", "HEAD"].includes(req.method) &&
      req.routeOptions.url !== "/v1/auth/logout"
        ? authorizedUntil(req.token)
        : undefined,
    org: req.token?.org ?? "-",
    tokenId: req.token?.id ?? null,
    action,
    path,
    status,
    ip: req.ip,
  });
  const audit = (...args: Parameters<typeof event>) => operations.record(event(...args));

  const app = Fastify({
    logger: opts.logger ?? false,
    disableRequestLogging: true, // The raw URL can contain query credentials.
    bodyLimit: MAX_BODY_BYTES,
  });

  app.addHook("onClose", close);

  // Treat octet-stream bodies as raw Buffers — no JSON parsing.
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) =>
    done(null, body),
  );

  await app.register(rateLimit, {
    max: (req) => {
      const tokenOrg = req.token?.org;
      if (tokenOrg && opts.rateLimit?.perOrg?.[tokenOrg] !== undefined) {
        return opts.rateLimit.perOrg[tokenOrg];
      }
      return opts.rateLimit?.defaultsPerMinute ?? 600;
    },
    timeWindow: "1 minute",
    keyGenerator: (req) => req.token?.org ?? req.ip,
    allowList: (req) => req.routeOptions.url === "/v1/health",
  });

  // #region -- Security / auth hooks -----------------------

  app.addHook("onRequest", async (_req, reply) => {
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer")
      .header("Cache-Control", "no-store");
  });

  app.addHook("onRequest", async (req, reply) => {
    if (
      req.routeOptions.url === "/v1/health" ||
      req.routeOptions.url === "/v1/ready" ||
      req.routeOptions.url === "/public/:id" ||
      req.routeOptions.url === "/v1/auth/login" ||
      req.routeOptions.url === "/v1/auth/tailscale" ||
      req.routeOptions.url === "/v1/auth/keyname/session" ||
      req.routeOptions.url === "/" ||
      req.routeOptions.url === "/login" ||
      req.routeOptions.url === "/files" ||
      req.routeOptions.url === "/releases" ||
      req.routeOptions.url === "/storage" ||
      req.routeOptions.url === "/repos" ||
      req.routeOptions.url === "/users" ||
      req.routeOptions.url === "/grants" ||
      req.routeOptions.url === "/tokens" ||
      req.routeOptions.url === "/audit" ||
      req.routeOptions.url === "/settings" ||
      req.routeOptions.url === "/settings/api-keys" ||
      req.routeOptions.url === "/settings/webhooks" ||
      req.routeOptions.url === "/settings/integrations" ||
      req.routeOptions.url === "/logs" ||
      req.routeOptions.url === "/webui/*"
    )
      return;

    const header = req.headers.authorization;
    const cookieToken = sessionCookie(req.headers.cookie);
    const route = req.routeOptions.url ?? "unknown";
    if ((typeof header !== "string" || !header.startsWith("Bearer ")) && !cookieToken) {
      await audit(req, "auth_fail", route, 401);
      reply.code(401).send({ error: "PLUTO_INVALID_TOKEN" });
      return reply;
    }
    const plaintext =
      typeof header === "string" && header.startsWith("Bearer ")
        ? header.slice("Bearer ".length).trim()
        : cookieToken!;
    if (plaintext.startsWith("tnk_")) {
      try {
        const operation = machineOperation(req.method, req.routeOptions.url);
        const identity = await verifyMachine(plaintext);
        if (operation !== "access" && !identity.key.grants.includes(machineOperations[operation]))
          throw new MachineError(403, "DOTLOCKER_MACHINE_GRANT_REQUIRED");
        if (
          (operation === "put" || operation === "delete") &&
          req.headers["x-dotlocker-confirm"] !== "change"
        )
          throw new MachineError(400, "DOTLOCKER_CHANGE_CONFIRMATION_REQUIRED");
        const params = req.params as {
          "*"?: string;
          org?: string;
          repo?: string;
          runtime?: string;
        };
        const prefix = `${identity.binding.org}/${identity.binding.repo}`;
        if (
          params["*"] !== undefined &&
          params["*"] !== prefix &&
          !params["*"].startsWith(prefix + "/")
        )
          throw new MachineError(403, "DOTLOCKER_MACHINE_BINDING_REQUIRED");
        if (["head", "versions"].includes(operation)) {
          if (
            params.org !== identity.binding.org ||
            params.repo !== identity.binding.repo ||
            !params.runtime ||
            !coversRuntime(
              identity.record,
              { org: params.org, repo: params.repo, runtime: params.runtime },
              "read",
            )
          )
            throw new MachineError(403, "DOTLOCKER_MACHINE_PATH_POLICY_REQUIRED");
        }
        req.machine = identity;
        req.token = identity.record; // Resource-policy envelope, never a user identity or persisted local token.
        return;
      } catch (error) {
        return reply.code(error instanceof MachineError ? error.status : 503).send({
          error: error instanceof MachineError ? error.message : "DOTLOCKER_MACHINE_UNAVAILABLE",
        });
      }
    }
    try {
      const logout = route === "/v1/auth/logout";
      if (scoped && !cookieToken) throw new UnauthorizedError();
      const session = await auth.verifyToken(scoped ? cookieToken! : plaintext);
      if (scoped && !logout) {
        const proof = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
        req.token = await bindHuman(auth, session, proof, route, req.method);
      } else {
        if (
          !logout &&
          session.userEmail &&
          (session.label.startsWith("keyname:") || (await auth.keynameIdentity(session.userEmail)))
        )
          throw new UnauthorizedError();
        req.token = session;
      }
    } catch (err: unknown) {
      if (!(err instanceof PlutoError)) throw err;
      await audit(req, "auth_fail", route, err.status || 401);
      return reply.code(err.status || 401).send({ error: err.code });
    }
    const warning = await sourceWarning(auth, req, req.token);
    if (warning) {
      app.log.warn({ org: req.token.org, service: req.token.service }, "pluto source warning");
      await operations.record({
        org: req.token.org,
        tokenId: req.token.id,
        action: "warning",
        path: route,
        status: 299,
        ip: req.ip,
        warning,
      });
    }
  });

  // #endregion ---------------------------------------------

  // #region -- Routes --------------------------------------

  const shares = shareStore(backend);
  const sendWebUi = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.header("Content-Type", "text/html; charset=utf-8").send(webUiHtml());
  app.get("/", sendWebUi);
  app.get("/login", sendWebUi);
  app.get("/files", sendWebUi);
  app.get("/releases", sendWebUi);
  app.get("/storage", sendWebUi);
  app.get("/repos", sendWebUi);
  app.get("/users", sendWebUi);
  app.get("/grants", async (_req, reply) => reply.redirect("/users"));
  app.get("/tokens", async (_req, reply) => reply.redirect("/settings/api-keys"));
  app.get("/audit", async (_req, reply) => reply.redirect("/logs"));
  app.get("/settings/api-keys", sendWebUi);
  app.get("/settings", sendWebUi);
  app.get("/settings/webhooks", sendWebUi);
  app.get("/settings/integrations", sendWebUi);
  app.get("/logs", sendWebUi);

  app.get("/webui/*", async (req, reply) => {
    const path = webUiAssetPath((req.params as { "*": string })["*"]);
    if (!path) return reply.code(404).send({ error: "PLUTO_NOT_FOUND" });
    return reply.header("Content-Type", contentType(path)).send(readFileSync(path));
  });

  app.addHook("preHandler", async (req, reply) => {
    const now = Date.now();
    if (req.machine && req.machine.key.expiresAt <= now)
      return reply.code(401).send({ error: "DOTLOCKER_INVALID_TENANCY_KEY" });
    if (req.token) checkDeadline(authorizedUntil(req.token));
  });
  // A proof or decision can expire while reading metadata, immutable bytes,
  // or candidate evidence. Check again before disclosing a successful read.
  app.addHook("onSend", async (req, reply, payload) => {
    if (
      !req.token ||
      (req.method !== "GET" && req.method !== "HEAD") ||
      reply.statusCode >= 400 ||
      authorizedUntil(req.token) > Date.now()
    )
      return payload;
    reply
      .code(401)
      .removeHeader("content-length")
      .header("content-type", "application/json; charset=utf-8");
    return JSON.stringify({
      error: req.machine ? "DOTLOCKER_INVALID_TENANCY_KEY" : "PLUTO_TOKEN_EXPIRED",
    });
  });
  app.get("/v1/control/access", async (req, reply) => {
    if (!req.machine) return reply.code(403).send({ error: "DOTLOCKER_TENANCY_KEY_REQUIRED" });
    const identity = req.machine;
    return {
      version: 1,
      principal: {
        kind: "key",
        id: identity.key.id,
        owner: identity.key.owner,
        expiresAt: identity.key.expiresAt,
      },
      fullPlatformAdministration: false,
      operations: Object.entries(machineOperations).map(([operation, grant]) => ({
        operation,
        requiredGrants: [grant],
        status: !identity.key.grants.includes(grant)
          ? "missing_permissions"
          : !identity.record.scopes.some(
                (scope) =>
                  scope.access === (["put", "delete"].includes(operation) ? "write" : "read") &&
                  (!["head", "versions"].includes(operation) ||
                    (scope.path.endsWith("/**") && scope.path.split("/").length <= 4)),
              )
            ? "missing_resource_permission"
            : "authorized",
      })),
      scopes: identity.record.scopes,
      unavailable: ["tenancy.manage", "tokens.manage", "public_shares.manage", "runtimes.publish"],
    };
  });

  healthRoutes(app, { version, backend, store });
  operationRoutes(app, auth, operations);
  accessRoutes(app, auth, writes);
  runtimeAccessRoutes(app, auth, metadata, operations);

  const shareInfo = shareRoutes(app, {
    shares,
    policy,
    auth,
    metadata,
    store,
    contentType: publicContentType,
    event,
  });

  storageRoutes(app, auth, metadata, store);

  app.post("/v1/auth/keyname/session", async (req, reply) => {
    const header = headerValue(req.headers.authorization);
    if (!header?.startsWith("Bearer "))
      return reply.code(401).send({ error: "PLUTO_KEYNAME_AUTH_REQUIRED" });
    try {
      if (!scoped) return reply.code(503).send({ error: "PLUTO_SERVER_UNREACHABLE" });
      const identity = await userAuthority(header.slice("Bearer ".length).trim());
      const user = await auth.boundKeynameUser(identity.subject);
      if (!user) return reply.code(403).send({ error: "PLUTO_FORBIDDEN" });
      const orgs = await accessibleOrgs(auth, user.email, identity);
      const org = orgs[0];
      if (!org) return reply.code(403).send({ error: "PLUTO_FORBIDDEN" });
      const expiresAt = Math.min(identity.expiresAt, Date.now() + 12 * 60 * 60 * 1000);
      const priorCookie = sessionCookie(req.headers.cookie);
      let priorSession: string | undefined;
      if (priorCookie) {
        try {
          const prior = await auth.verifyToken(priorCookie);
          if (prior.userEmail === user.email && isSessionToken(prior)) priorSession = prior.id;
        } catch (error) {
          // An invalid, expired, or revoked prior cookie is safe to ignore, not a database outage.
          if (!(error instanceof PlutoError) || error.status !== 401) throw error;
        }
      }
      checkDeadline(expiresAt);
      const { plaintext, record } = await writes.mintToken(
        {
          org,
          scopes: [{ path: `${org}/_session`, access: "read" }],
          label: `keyname:${identity.subject}`,
          expiresAt,
          userEmail: user.email,
        },
        (tokenId) => ({
          ...event(req, "auth", "keyname/session", 200),
          org,
          tokenId,
          authorizedUntil: expiresAt,
        }),
        priorSession,
      );
      setAuthCookies(reply, plaintext, record.id, expiresAt);
      return reply.send({ org, orgs, userEmail: user.email, expiresAt });
    } catch (err: unknown) {
      if (err instanceof PlutoError) return reply.code(err.status || 500).send({ error: err.code });
      app.log.warn("Keyname session unavailable");
      return reply.code(401).send({ error: "PLUTO_KEYNAME_AUTH_FAILED" });
    }
  });

  legacyLoginRoutes(app, auth, writes, scoped, setAuthCookies);

  app.post("/v1/auth/switch-org", async (req, reply) => {
    const token = req.token!;
    const body = req.body as { org?: string } | null;
    if (!token.userEmail || !body?.org || !isValidOrgName(body.org))
      return reply.code(400).send({ error: "PLUTO_INVALID_PATH" });
    if (
      !isSessionToken(token) ||
      (token.authority && !token.authority.member(body.org)) ||
      !(await auth.hasAnyGrant(token.userEmail, body.org))
    )
      return reply.code(403).send({ error: "PLUTO_FORBIDDEN" });
    const scopes = [{ path: `${body.org}/_session`, access: "read" as const }];
    const result = await sessionInfo(auth, { ...token, org: body.org, scopes });
    checkDeadline(authorizedUntil(token));
    await writes.switchTokenOrg(token.id, body.org, {
      ...event(req, "auth", "switch-org", 200),
      org: body.org,
    });
    return reply.send(result);
  });

  app.post("/v1/auth/logout", async (req, reply) => {
    const token = req.token!;
    const logout = event(req, "auth", "logout", 204);
    if (isSessionToken(token)) await writes.revokeToken(token.id, logout);
    else await operations.record(logout);
    clearAuthCookies(reply);
    return reply.code(204).send();
  });

  app.get("/v1/me", async (req) => sessionInfo(auth, req.token!));

  app.post("/v1/orgs", async (req, reply) => {
    const token = req.token!;
    if (!isSessionToken(token)) return reply.code(403).send({ error: "PLUTO_FORBIDDEN" });
    const body = req.body as { name?: string } | null;
    const name = typeof body?.name === "string" ? body.name.trim().toLowerCase() : undefined;
    if (!token.userEmail || !name || !isValidOrgName(name))
      return reply.code(400).send({ error: "PLUTO_INVALID_ORG" });
    try {
      await writes.createOrganization(name, token.userEmail, event(req, "org", name, 201));
      return reply.code(201).send({ org: name });
    } catch (err: unknown) {
      if (err instanceof PlutoError) return reply.code(err.status || 500).send({ error: err.code });
      throw err;
    }
  });

  tokenRoutes(app, auth, writes);

  fileRoutes(app, { auth, metadata, store, policy, shareInfo, operations, event });

  runtimeRoutes(app, {
    releases,
    releaseEvidence: opts.releaseEvidence,
    auth,
    metadata,
    store,
    policy,
    operations,
  });

  // #endregion ---------------------------------------------

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof PlutoError) {
      reply.code(err.status || 500).send({ error: err.code });
      return;
    }
    // Never reflect the parser's message (potentially the request body) or an
    // untrusted upstream status. Preserve the known Fastify client failures.
    if (err instanceof Error && "statusCode" in err) {
      switch (err.statusCode) {
        case 400:
          return reply.code(400).send({ error: "PLUTO_INVALID_BODY" });
        case 413:
          return reply.code(413).send({ error: "PLUTO_PAYLOAD_TOO_LARGE" });
        case 415:
          return reply.code(415).send({ error: "PLUTO_UNSUPPORTED_MEDIA_TYPE" });
        case 429:
          return reply.code(429).send({ error: "PLUTO_RATE_LIMITED" });
      }
    }
    app.log.error({ route: _req.routeOptions.url }, "request failed");
    reply.code(500).send({ error: "PLUTO_INTERNAL" });
  });

  return app;
}

function sessionCookie(header: string | undefined) {
  if (!header) return undefined;
  const prefix = "auth_token=";
  const matches = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(prefix));
  if (matches.length !== 1) return undefined;
  try {
    return decodeURIComponent(matches[0].slice(prefix.length));
  } catch {
    return undefined;
  }
}

function setAuthCookies(
  reply: FastifyReply,
  token: string,
  refreshToken: string,
  expiresAt: number,
): void {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  const secure =
    (process.env.DOTLOCKER_COOKIE_SECURE ?? process.env.PLUTO_COOKIE_SECURE) === "true" ||
    process.env.NODE_ENV === "production";
  const attrs = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  reply.header("Set-Cookie", [
    `auth_token=${encodeURIComponent(token)}; ${attrs}`,
    `refresh_token=${encodeURIComponent(refreshToken)}; ${attrs}`,
  ]);
}

function clearAuthCookies(reply: FastifyReply): void {
  reply.header("Set-Cookie", [
    "auth_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
    "refresh_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
  ]);
}

function contentType(path: string): string {
  if (path.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

async function sourceWarning(
  auth: AuthStore,
  req: FastifyRequest,
  token: TokenRecord,
): Promise<string | null> {
  if (!token.service) return null;
  const service = await auth.service(token.org, token.service);
  const region =
    headerValue(req.headers["x-pluto-region"]) ??
    headerValue(req.headers["cf-ipcountry"]) ??
    headerValue(req.headers["x-vercel-ip-country"]);
  return serviceWarningForRequest(
    service,
    req.ip ?? null,
    region && /^[a-z]{2}(?:-[a-z0-9-]{1,24})?$/i.test(region) ? region : null,
  );
}

function publicContentType(path: string): string {
  const extension = path.split(".").at(-1)?.toLowerCase();
  return (
    {
      css: "text/css; charset=utf-8",
      gif: "image/gif",
      html: "text/html; charset=utf-8",
      ico: "image/x-icon",
      jpeg: "image/jpeg",
      jpg: "image/jpeg",
      js: "text/javascript; charset=utf-8",
      json: "application/json; charset=utf-8",
      png: "image/png",
      svg: "image/svg+xml",
      txt: "text/plain; charset=utf-8",
      webp: "image/webp",
      woff: "font/woff",
      woff2: "font/woff2",
    }[extension ?? ""] ?? "application/octet-stream"
  );
}

function headerValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

// #endregion ------------------------------------------------
