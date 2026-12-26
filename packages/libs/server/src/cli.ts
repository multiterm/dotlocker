// #region -- Operator CLI subcommands ----------------------

import { join } from "node:path";
import { existsSync, fstatSync, mkdirSync, writeFileSync } from "node:fs";
import type { Argv, CommandModule } from "yargs";
import { openServiceDb } from "./db/sqlite.js";
import { databaseUrl, openBackend } from "./db/backend.js";
import { runWebhookWorker, webhookTransport } from "./webhook-worker.js";
import { FileStore, filesystemInventory } from "./files.js";
import { configuredS3Store, objectStoreFromEnvironment } from "./object-store.js";
import { retentionPreview } from "./retention.js";
import { buildServer } from "./http.js";
import { signedReleaseEvidence } from "./signed-evidence.js";
import { createOrg, listOrgs, mintToken, listTokens, revokeToken } from "./tokens.js";
import type { Access, TokenScope } from "@dotlocker/shared";
import { ConfigError, PlutoError, requirePrivateOutput } from "@dotlocker/shared";
import {
  requireBroadWriteConfirmation,
  requireKeyGrants,
  reviewKeyScopes,
  standaloneLabel,
} from "./key-policy.js";
import { requiresTenancy } from "./tenancy.js";
import { createUser, listUsers, verifyUserEmail } from "./users.js";
import { listServices, upsertService } from "./services.js";
import {
  grantOrgAdmin,
  grantRepo,
  grantRuntime,
  listOrgGrants,
  listUserGrants,
  revokeGrant,
  type GrantAccess,
} from "./grants.js";

interface ServerCommonArgs {
  readonly data: string;
}

// These legacy operator commands are SQLite-only. A successful write to a
// shadow database would not change the PostgreSQL authority used by the API.
function openDb(path: string) {
  if (
    ["DOTLOCKER_DATABASE_URL", "PLUTO_DATABASE_URL", "DATABASE_URL"].some(
      (name) => process.env[name] !== undefined,
    )
  )
    throw new ConfigError("PLUTO_CONFIG_INVALID", "Local operator commands require SQLite mode");
  return openServiceDb(path);
}

const dataDirOption = {
  alias: "d",
  type: "string" as const,
  describe: "Dotlocker data directory (DB + ciphertext files)",
  default: process.env.DOTLOCKER_DATA_DIR ?? process.env.PLUTO_DATA_DIR ?? "/data",
};

// #region -- pluto serve ----------------------------------

interface ServeArgs extends ServerCommonArgs {
  readonly port: number;
  readonly host: string;
}

const serveCommand: CommandModule<unknown, ServeArgs> = {
  command: "serve",
  describe: "Start the Dotlocker HTTP server",
  builder: (yargs: Argv) =>
    yargs
      .option("data", dataDirOption)
      .option("port", {
        alias: "p",
        type: "number",
        default: Number(process.env.PORT ?? 3000),
      })
      .option("host", {
        type: "string",
        default: process.env.HOST ?? "0.0.0.0",
      }) as Argv<ServeArgs>,
  handler: async (args) => {
    const releaseEvidence = signedReleaseEvidence(process.env.DOTLOCKER_RELEASE_EVIDENCE);
    mkdirSync(args.data, { recursive: true });
    const store = objectStoreFromEnvironment(new FileStore({ root: join(args.data, "files") }));
    const app = await buildServer({
      sqlitePath: join(args.data, "pluto.db"),
      store,
      releaseEvidence,
      logger: true,
    });
    try {
      await app.listen({ port: args.port, host: args.host });
    } catch (error) {
      await app.close();
      throw error;
    }
    // Fastify logs the listening line itself when logger=true.
  },
};

// #endregion --------------------------------------------

type PreviewArgs = ServerCommonArgs & { "grace-days": number };
const previewCommand: CommandModule<unknown, PreviewArgs> = {
  command: "retention-preview",
  describe: "Count retained and expired blobs across all organizations (read-only, no deletion)",
  builder: (yargs: Argv) =>
    yargs.option("data", dataDirOption).option("grace-days", {
      describe: "Days to protect objects after last expiry or deletion (1–3650)",
      type: "number",
      default: 7,
    }) as Argv<PreviewArgs>,
  handler: async (args) => {
    const store = configuredS3Store() ?? {
      inventory: () => filesystemInventory(join(args.data, "files")),
    };
    const { backend, close } = await openBackend({
      sqlitePath: join(args.data, "pluto.db"),
      readOnlySqlite: true,
    });
    try {
      const report = await retentionPreview(backend, store, { graceDays: args["grace-days"] });
      process.stdout.write(JSON.stringify(report) + "\n");
      if (report.missingProtected) process.exitCode = 1;
    } finally {
      await close();
    }
  },
};

const webhookWorkerCommand: CommandModule<unknown, ServerCommonArgs> = {
  command: "webhook-worker",
  describe:
    "Deliver signed events using the configured database and DOTLOCKER_WEBHOOK_DESTINATIONS",
  builder: (yargs: Argv) => yargs.option("data", dataDirOption) as Argv<ServerCommonArgs>,
  handler: async (args) => {
    const post = webhookTransport(process.env.DOTLOCKER_WEBHOOK_DESTINATIONS);
    const sqlitePath = join(args.data, "pluto.db");
    if (!databaseUrl() && !existsSync(sqlitePath))
      throw new ConfigError("PLUTO_CONFIG_MISSING", "Missing webhook database");
    const { backend, close } = await openBackend({ sqlitePath });
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    try {
      await runWebhookWorker(backend, post, controller.signal);
    } finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      await close();
    }
  },
};

// #region -- pluto org -----------------------------------

const orgCommand: CommandModule<unknown, ServerCommonArgs> = {
  command: "org <action>",
  describe: "Manage orgs",
  builder: (yargs: Argv) =>
    yargs
      .option("data", dataDirOption)
      .command<ServerCommonArgs & { readonly name: string }>(
        "create <name>",
        "Create a new org",
        (y) =>
          y.positional("name", {
            describe: "Org name (lowercase, dash-allowed)",
            type: "string",
            demandOption: true,
          }),
        (args) => {
          const db = openDb(join(args.data, "pluto.db"));
          createOrg(db, args.name);
          process.stdout.write(`created org '${args.name}'\n`);
        },
      )
      .command<ServerCommonArgs>(
        "list",
        "List orgs",
        (y) => y,
        (args) => {
          const db = openDb(join(args.data, "pluto.db"));
          for (const name of listOrgs(db)) {
            process.stdout.write(`${name}\n`);
          }
        },
      )
      .demandCommand(1) as Argv<ServerCommonArgs>,
  handler: () => {
    // routed by subcommand builder
  },
};

// #endregion --------------------------------------------

// #region -- pluto user ---------------------------------

interface UserCreateArgs extends ServerCommonArgs {
  readonly email: string;
  readonly verified?: boolean;
}

const userCommand: CommandModule<unknown, ServerCommonArgs> = {
  command: "user <action>",
  describe: "Manage users (emails only)",
  builder: (yargs: Argv) =>
    yargs
      .option("data", dataDirOption)
      .command<UserCreateArgs>(
        "create <email>",
        "Create a standalone user (requires a private DOTLOCKER_PASSWORD binding)",
        (y) =>
          y
            .positional("email", { type: "string", demandOption: true })
            .option("verified", { type: "boolean", default: false }),
        (args) => {
          const password = process.env.DOTLOCKER_PASSWORD;
          if (!password || requiresTenancy())
            throw new ConfigError("PLUTO_CONFIG_INVALID", "Standalone password binding required");
          const db = openDb(join(args.data, "pluto.db"));
          const user = createUser(db, {
            email: args.email,
            password,
            verified: args.verified ?? false,
          });
          process.stdout.write(`${user.email}\tverified=${user.verifiedAt !== null}\n`);
        },
      )
      .command<ServerCommonArgs & { readonly email: string }>(
        "verify <email>",
        "Mark a user's email as verified",
        (y) => y.positional("email", { type: "string", demandOption: true }),
        (args) => {
          const db = openDb(join(args.data, "pluto.db"));
          const user = verifyUserEmail(db, args.email);
          process.stdout.write(`${user.email}\tverified=true\n`);
        },
      )
      .command<ServerCommonArgs>(
        "list",
        "List users",
        (y) => y,
        (args) => {
          const db = openDb(join(args.data, "pluto.db"));
          for (const user of listUsers(db)) {
            process.stdout.write(`${user.email}\tverified=${user.verifiedAt !== null}\n`);
          }
        },
      )
      .demandCommand(1) as Argv<ServerCommonArgs>,
  handler: () => {
    // routed by subcommand builder
  },
};

// #endregion --------------------------------------------

// #region -- pluto service ------------------------------

interface ServiceUpsertArgs extends ServerCommonArgs {
  readonly org: string;
  readonly name: string;
  readonly owner?: string;
  readonly allow?: readonly string[];
}

const serviceCommand: CommandModule<unknown, ServerCommonArgs> = {
  command: "service <action>",
  describe: "Manage services and source-warning allowlists",
  builder: (yargs: Argv) =>
    yargs
      .option("data", dataDirOption)
      .command<ServiceUpsertArgs>(
        "upsert <name>",
        "Create or update a service",
        (y) =>
          y
            .positional("name", { type: "string", demandOption: true })
            .option("org", { type: "string", demandOption: true })
            .option("owner", { type: "string", describe: "Owner email" })
            .option("allow", {
              type: "string",
              array: true,
              describe: "Allowed source IP, CIDR, or region:<code>. Repeatable.",
            }),
        (args) => {
          const db = openDb(join(args.data, "pluto.db"));
          const service = upsertService(db, {
            org: args.org,
            name: args.name,
            ownerEmail: args.owner ?? null,
            allowedSources: args.allow ?? [],
          });
          process.stdout.write(
            `${service.org}/${service.name}\towner=${service.ownerEmail ?? "-"}\tallow=${service.allowedSources.join(",")}\n`,
          );
        },
      )
      .command<ServerCommonArgs & { readonly org: string }>(
        "list",
        "List services for an org",
        (y) => y.option("org", { type: "string", demandOption: true }),
        (args) => {
          const db = openDb(join(args.data, "pluto.db"));
          for (const service of listServices(db, args.org)) {
            process.stdout.write(
              `${service.org}/${service.name}\towner=${service.ownerEmail ?? "-"}\tallow=${service.allowedSources.join(",")}\n`,
            );
          }
        },
      )
      .demandCommand(1) as Argv<ServerCommonArgs>,
  handler: () => {
    // routed by subcommand builder
  },
};

// #endregion --------------------------------------------

// #region -- pluto token --------------------------------

interface TokenCreateArgs extends ServerCommonArgs {
  readonly org: string;
  readonly scope: readonly string[];
  readonly confirmBroadWrite?: boolean;
  readonly label?: string;
  readonly expires?: string;
  readonly user?: string;
  readonly service?: string;
}

const tokenCommand: CommandModule<unknown, ServerCommonArgs> = {
  command: "token <action>",
  describe: "Manage tokens",
  builder: (yargs: Argv) =>
    yargs
      .option("data", dataDirOption)
      .command<TokenCreateArgs>(
        "create",
        "Mint a local token to private descriptor 3 (DOTLOCKER_TOKEN_FD=3)",
        (y) =>
          y
            .option("org", { type: "string", demandOption: true })
            .option("confirm-broad-write", {
              type: "boolean",
              describe: "Confirm write access across multiple runtimes or repositories",
            })
            .option("scope", {
              type: "string",
              array: true,
              demandOption: true,
              describe: "Scope as '<path>:<read|write>'. Repeatable. e.g. 'acme/payments/**:read'",
            })
            .option("label", { type: "string" })
            .option("expires", {
              type: "string",
              describe: "Duration like '30d', '24h', '1y' or 'never' (default never)",
            })
            .option("user", {
              type: "string",
              describe: "Verified owner email for this token",
            })
            .option("service", {
              type: "string",
              describe: "Registered service this token is for, e.g. portal/api-server",
            }),
        (args) => {
          if (requiresTenancy())
            throw new ConfigError(
              "PLUTO_CONFIG_INVALID",
              "Local keys are unavailable in Tenancy mode",
            );
          if (!standaloneLabel.safeParse(args.label ?? "").success)
            throw new ConfigError("PLUTO_CONFIG_INVALID", "Invalid or reserved key label");
          const scopes = args.scope.map(parseScopeArg);
          reviewKeyScopes(args.org, scopes, args.confirmBroadWrite);
          requirePrivateOutput(process.env.DOTLOCKER_TOKEN_FD, fstatSync, process.getuid?.());
          const db = openDb(join(args.data, "pluto.db"));
          try {
            db.transaction(() => {
              if (args.user !== undefined)
                requireKeyGrants(scopes, listUserGrants(db, args.user, args.org));
              const { plaintext } = mintToken(db, {
                org: args.org,
                scopes,
                label: args.label ?? "",
                expiresAt: parseExpiry(args.expires),
                userEmail: args.user ?? null,
                service: args.service ?? null,
              });
              writeFileSync(3, plaintext);
            }).immediate();
          } finally {
            db.close();
          }
        },
      )
      .command<ServerCommonArgs & { readonly org: string }>(
        "list",
        "List tokens for an org",
        (y) => y.option("org", { type: "string", demandOption: true }),
        (args) => {
          const db = openDb(join(args.data, "pluto.db"));
          for (const t of listTokens(db, args.org)) {
            const status = t.revokedAt
              ? "revoked"
              : t.expiresAt && t.expiresAt <= Date.now()
                ? "expired"
                : "active";
            process.stdout.write(
              `${t.id}\t${status}\t${t.service ?? "-"}\t${t.userEmail ?? "-"}\t${t.label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ") || "(no label)"}\n`,
            );
          }
        },
      )
      .command<ServerCommonArgs & { readonly id: string }>(
        "revoke <id>",
        "Revoke a token",
        (y) =>
          y.positional("id", {
            type: "string",
            describe: "Token id",
            demandOption: true,
          }),
        (args) => {
          const db = openDb(join(args.data, "pluto.db"));
          revokeToken(db, args.id);
          process.stdout.write(`revoked '${args.id}'\n`);
        },
      )
      .demandCommand(1) as Argv<ServerCommonArgs>,
  handler: () => {
    // routed by subcommand builder
  },
};

// #endregion --------------------------------------------

const grantCommand: CommandModule<unknown, ServerCommonArgs> = {
  command: "grant <action>",
  describe: "Manage user grants",
  builder: (yargs: Argv) =>
    yargs
      .option("data", dataDirOption)
      .option("confirm-broad-write", {
        type: "boolean",
        describe: "Confirm granting organization admin or repository-wide write access",
      })
      .command<
        ServerCommonArgs & {
          readonly email: string;
          readonly org: string;
          readonly confirmBroadWrite?: boolean;
        }
      >(
        "org-admin <email>",
        "Grant org-admin access",
        (y) =>
          y
            .positional("email", { type: "string", demandOption: true })
            .option("org", { type: "string", demandOption: true }),
        (args) => {
          requireBroadWriteConfirmation(args.confirmBroadWrite);
          const db = openDb(join(args.data, "pluto.db"));
          const grant = grantOrgAdmin(db, args.email, args.org);
          process.stdout.write(`${grant.email}\t${grant.org}\torg_admin\n`);
        },
      )
      .command<
        ServerCommonArgs & {
          readonly email: string;
          readonly org: string;
          readonly repo: string;
          readonly access: GrantAccess;
          readonly confirmBroadWrite?: boolean;
        }
      >(
        "repo <email>",
        "Grant repo access",
        (y) =>
          y
            .positional("email", { type: "string", demandOption: true })
            .option("org", { type: "string", demandOption: true })
            .option("repo", { type: "string", demandOption: true })
            .option("access", {
              type: "string",
              choices: ["read", "write", "admin"] as const,
              demandOption: true,
            }),
        (args) => {
          if (args.access !== "read") requireBroadWriteConfirmation(args.confirmBroadWrite);
          const db = openDb(join(args.data, "pluto.db"));
          const grant = grantRepo(db, {
            email: args.email,
            org: args.org,
            repo: args.repo,
            access: args.access,
          });
          process.stdout.write(`${grant.email}\t${grant.org}/${grant.repo}\t${grant.access}\n`);
        },
      )
      .command<
        ServerCommonArgs & {
          readonly email: string;
          readonly org: string;
          readonly repo: string;
          readonly runtime: string;
          readonly access: GrantAccess;
        }
      >(
        "runtime <email>",
        "Grant runtime access",
        (y) =>
          y
            .positional("email", { type: "string", demandOption: true })
            .option("org", { type: "string", demandOption: true })
            .option("repo", { type: "string", demandOption: true })
            .option("runtime", { type: "string", demandOption: true })
            .option("access", {
              type: "string",
              choices: ["read", "write", "admin"] as const,
              demandOption: true,
            }),
        (args) => {
          const db = openDb(join(args.data, "pluto.db"));
          const grant = grantRuntime(db, {
            email: args.email,
            org: args.org,
            repo: args.repo,
            runtime: args.runtime,
            access: args.access,
          });
          process.stdout.write(
            `${grant.email}\t${grant.org}/${grant.repo}/${grant.runtime}\t${grant.access}\n`,
          );
        },
      )
      .command<ServerCommonArgs & { readonly email?: string; readonly org?: string }>(
        "list [email]",
        "List grants for a user or org",
        (y) =>
          y
            .positional("email", { type: "string" })
            .option("org", { type: "string", demandOption: true }),
        (args) => {
          const db = openDb(join(args.data, "pluto.db"));
          const grants = args.email
            ? listUserGrants(db, args.email, args.org)
            : listOrgGrants(db, args.org!);
          for (const g of grants)
            process.stdout.write(
              `${g.kind}\t${g.email}\t${g.org}\t${g.repo ?? "-"}\t${g.runtime ?? "-"}\t${g.access}\n`,
            );
        },
      )
      .command<
        ServerCommonArgs & {
          readonly email: string;
          readonly org: string;
          readonly repo?: string;
          readonly runtime?: string;
        }
      >(
        "revoke <email>",
        "Revoke an org/repo/runtime grant",
        (y) =>
          y
            .positional("email", { type: "string", demandOption: true })
            .option("org", { type: "string", demandOption: true })
            .option("repo", { type: "string" })
            .option("runtime", { type: "string" }),
        (args) => {
          const db = openDb(join(args.data, "pluto.db"));
          revokeGrant(db, {
            email: args.email,
            org: args.org,
            repo: args.repo ?? null,
            runtime: args.runtime ?? null,
          });
          process.stdout.write(`revoked grant for ${args.email}\n`);
        },
      )
      .demandCommand(1) as Argv<ServerCommonArgs>,
  handler: () => {},
};

export const operatorCommands: ReadonlyArray<CommandModule<unknown, never>> = [
  serveCommand as unknown as CommandModule<unknown, never>,
  webhookWorkerCommand as unknown as CommandModule<unknown, never>,
  previewCommand as unknown as CommandModule<unknown, never>,
  orgCommand as unknown as CommandModule<unknown, never>,
  userCommand as unknown as CommandModule<unknown, never>,
  serviceCommand as unknown as CommandModule<unknown, never>,
  tokenCommand as unknown as CommandModule<unknown, never>,
  grantCommand as unknown as CommandModule<unknown, never>,
];

function parseScopeArg(raw: string): TokenScope {
  const idx = raw.lastIndexOf(":");
  if (idx === -1) {
    throw new PlutoError(
      "PLUTO_INVALID_SCOPE",
      `scope must be '<path>:<read|write>' (got '${raw}')`,
      0,
    );
  }
  const path = raw.slice(0, idx);
  const access = raw.slice(idx + 1) as Access;
  if (access !== "read" && access !== "write") {
    throw new PlutoError(
      "PLUTO_INVALID_SCOPE",
      `access must be 'read' or 'write' (got '${access}')`,
      0,
    );
  }
  return { path, access };
}

function parseExpiry(s: string | undefined): number | null {
  if (!s || s === "never") return null;
  const m = /^(\d+)([smhdy])$/.exec(s);
  if (!m) {
    throw new PlutoError(
      "PLUTO_CONFIG_INVALID",
      `expires must match like '30d', '24h', '1y' (got '${s}')`,
      0,
    );
  }
  const n = Number(m[1]);
  const unit = m[2];
  const ms =
    unit === "s"
      ? 1000
      : unit === "m"
        ? 60_000
        : unit === "h"
          ? 3_600_000
          : unit === "d"
            ? 86_400_000
            : 31_536_000_000; // y
  if (!Number.isSafeInteger(n) || n <= 0 || n * ms > 315360000000)
    throw new ConfigError("PLUTO_CONFIG_INVALID", "Invalid key lifetime");
  return Date.now() + n * ms;
}

// #endregion ------------------------------------------------
