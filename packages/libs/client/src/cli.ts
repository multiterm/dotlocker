import { spawn } from "node:child_process";
import { fstatSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import prompts from "prompts";
import type { Argv, CommandModule } from "yargs";
import { createHash } from "node:crypto";
import {
  ConfigError,
  ConflictError,
  diffManifests,
  integrations,
  PlutoError,
  requirePrivateOutput,
  treePreimage,
  resolveVersion,
  runtimePrefix,
  type Integration,
} from "@dotlocker/shared";
import {
  diagnoseRuntime,
  inspectPreparedSchema,
  runtimeSetup,
  runtimeStatus,
  versionSummaries,
  compareReleases,
  runtimeDrift,
} from "./diagnostics.js";
import {
  discoverConfigFile,
  resolveClient,
  resolveFramework,
  type CliFlags,
  type ResolvedClient,
} from "./config.js";
import { PlutoClient, safeServer } from "./http.js";
import {
  prepareLocal,
  pullFiles,
  pushFiles,
  stageFiles,
  syncFiles,
  verifyManifest,
} from "./transfer.js";
import { preparedRuntime, runtimeTarget } from "./activation.js";

interface Args extends CliFlags {
  cwd?: string;
  json?: boolean;
  out?: string;
  dir?: string;
  version?: string;
  expectedVersion?: string;
  profile?: string;
  force?: boolean;
  dryRun?: boolean;
  from?: string;
  to?: string;
  ref?: string;
  email?: string;
  integration?: Integration;
  inspectPrepared?: boolean;
  _: Array<string | number>;
  "--"?: string[];
}
function options(y: Argv) {
  return y
    .option("server", { type: "string", describe: "Dotlocker API origin" })
    .option("org", { type: "string" })
    .option("repo", { type: "string" })
    .option("runtime", { type: "string", describe: "Repository runtime name" })
    .option("target-dir", { type: "string", describe: "Runtime root (default: .locker)" })
    .option("config", { type: "string", alias: "c", describe: "Explicit repository config" })
    .option("json", { type: "boolean", describe: "Machine-readable output" });
}
const output = (y: Argv) => y.option("out", { type: "string", describe: "Activation directory" });
const source = (y: Argv) =>
  y.positional("dir", { type: "string", describe: "Local runtime source" });
const expected = (y: Argv) =>
  y.option("expected-version", {
    type: "string",
    describe: "Reviewed parent hash, or empty for the initial version",
  });
const pinned = (y: Argv) =>
  y
    .version(false)
    .option("version", { type: "string", describe: "Exact or unambiguous published hash" });
const cwd = (args: Args) => args.cwd ?? process.cwd();
const local = (flags: Args) => resolveFramework({ flags, cwd: cwd(flags), prompt: null });
const cloud = (flags: Args) =>
  resolveClient({
    flags,
    cwd: cwd(flags),
    prompt: !flags.json && process.stdin.isTTY ? prompt : null,
  });
async function prompt(field: "server" | "org" | "repo" | "token") {
  const response = await prompts({
    type: field === "token" ? "password" : "text",
    name: "value",
    message: `Dotlocker ${field}`,
  });
  if (!response.value) throw new ConfigError("PLUTO_CONFIG_MISSING", `missing ${field}`);
  return response.value;
}
function command(
  command: string,
  describe: string,
  handler: (args: Args) => Promise<unknown>,
  configure: (y: Argv) => Argv = (y) => y,
): CommandModule<unknown, never> {
  return {
    command,
    describe,
    builder: (y: Argv) => configure(options(y)),
    handler: async (args: Args) => {
      const result = await handler(args);
      if (result !== undefined)
        process.stdout.write(JSON.stringify(result, null, args.json ? 0 : 2) + "\n");
    },
  } as unknown as CommandModule<unknown, never>;
}

/** An allowlist, not a blacklist of today's transport credential names. */
export function applicationEnvironment(r: ResolvedClient, env = process.env): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "LANG", "TERM", "TZ", "LC_ALL", "SYSTEMROOT", "TMPDIR", "NODE_ENV"])
    if (env[key]) child[key] = env[key];
  child.DOTLOCKER_RUNTIME = r.runtime;
  child.ENVX_RUNTIME = r.runtime;
  if (r.managed) child.ENVX_ENV = r.runtime;
  if (r.managed) child.ENVX_DIR = runtimeTarget(r);
  return child;
}
async function exec(args: Args) {
  const [bin, ...argv] = args["--"] ?? args._.slice(1).map(String);
  if (!bin)
    throw new ConfigError("PLUTO_CONFIG_INVALID", "usage: dotlocker exec -- <command> [args...]");
  const r = await cloud(args);
  const prepared = await pullFiles(r, undefined, args.version);
  if (r.managed) preparedRuntime(r, prepared.hash);
  process.exitCode = await new Promise<number>((done, fail) => {
    const child = spawn(bin, argv, { env: applicationEnvironment(r), stdio: "inherit" });
    child.once("error", fail);
    child.once("exit", (code) => done(code ?? 1));
  });
}

async function init(args: Args) {
  const root = resolve(cwd(args));
  const managed = args.profile === "sandblocks";
  if (args.profile && !["sandblocks", "local"].includes(args.profile))
    throw new ConfigError("PLUTO_CONFIG_INVALID", "unknown profile");
  // Do not execute or select a runtime from an existing repository config on re-init.
  if (
    managed &&
    (discoverConfigFile({ cwd: root }) ||
      lstatSync(join(root, "config/dotlocker-runtime.json"), { throwIfNoEntry: false }))
  )
    throw new ConflictError("repository configuration already exists");
  const r = await local(args);
  runtimePrefix(r);
  const server = r.server ? safeServer(r.server) : undefined;
  if (managed && (!server || r.sources.org === "default" || r.sources.repo === "default"))
    throw new ConfigError("PLUTO_CONFIG_MISSING", "set server, org and repo for Sandblocks");
  const targetDir = args.targetDir ?? ".locker";
  const mapping = { development: "dev", preview: "preview", production: "prod" };
  const config = {
    server,
    org: r.org,
    repo: r.repo,
    targetDir,
    ...(managed
      ? { profile: "sandblocks", runtimeMap: mapping, required: [] }
      : { runtime: r.runtime }),
  };
  const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
  const files: Record<string, string> = managed
    ? {
        "config/dotlocker.config.ts": `export default ${json(config)}`,
        "config/dotlocker-runtime.json": json({
          config: "config/dotlocker.config.ts",
          layout: "directory",
          file: ".env",
          cascade: false,
          autoDetect: false,
          override: false,
          prepare: "dotlocker pull --config config/dotlocker.config.ts --version <approved-hash>",
          start: "rune start",
          cache: false,
        }),
      }
    : { "dotlocker.config.json": json(config) };
  const paths = Object.keys(files);
  for (const path of paths) {
    const abs = join(root, path);
    const entry = lstatSync(abs, { throwIfNoEntry: false });
    if (
      lstatSync(dirname(abs), { throwIfNoEntry: false })?.isSymbolicLink() ||
      (entry && (managed || !args.force || !entry.isFile() || entry.nlink !== 1))
    )
      throw new ConflictError("configuration already exists or path is unsafe");
  }
  if (!args.dryRun)
    for (const path of paths) {
      const abs = join(root, path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, files[path], { mode: 0o644, flag: !managed && args.force ? "w" : "wx" });
    }
  return { paths, created: !args.dryRun, config };
}
async function status(args: Args) {
  return runtimeStatus(await cloud(args));
}
async function plan(args: Args) {
  const r = await cloud(args);
  const files = prepareLocal(r, args.dir);
  const head = await new PlutoClient(r).runtimeHead(r.org, r.repo, r.runtime);
  const before = head ? verifyManifest(r, head) : [];
  const treeHash = createHash("sha256").update(treePreimage(files)).digest("hex");
  return {
    namespace: runtimePrefix(r),
    expectedVersion: head?.hash ?? "empty",
    treeHash,
    ...diffManifests(before, files),
  };
}
async function diff(args: Args) {
  return compareReleases(await cloud(args), args.from!, args.to!);
}
async function rollback(args: Args) {
  const r = await cloud(args);
  const client = new PlutoClient(r);
  if (!args.expectedVersion)
    throw new ConfigError("PLUTO_CONFIG_MISSING", "rollback requires --expected-version");
  const versions = await client.runtimeVersions(r.org, r.repo, r.runtime);
  const prior = resolveVersion(versions, args.ref!);
  const parent = resolveVersion(versions, args.expectedVersion);
  const files = verifyManifest(r, prior);
  verifyManifest(r, parent);
  if (r.managed && (files.length !== 1 || files[0].path !== ".env"))
    throw new ConflictError("not a managed snapshot");
  const { created, version } = await client.commitRuntime(
    r.org,
    r.repo,
    r.runtime,
    files,
    parent.hash,
    prior.hash,
  );
  verifyManifest(r, version);
  if (created && version.parentHash !== parent.hash)
    throw new ConflictError("invalid restore parent");
  return { created, hash: version.hash, restoredFrom: prior.hash };
}
async function login(args: Args) {
  const server = args.server ?? process.env.DOTLOCKER_SERVER ?? process.env.PLUTO_SERVER;
  const org = args.org ?? process.env.DOTLOCKER_ORG ?? process.env.PLUTO_ORG;
  const email = args.email ?? process.env.DOTLOCKER_EMAIL ?? process.env.PLUTO_EMAIL;
  const password = process.env.DOTLOCKER_PASSWORD ?? process.env.PLUTO_PASSWORD;
  if (!email || !org || !password || !server)
    throw new ConfigError(
      "PLUTO_CONFIG_MISSING",
      "legacy login requires server, org, email and a password binding",
    );
  // Check the descriptor contract before sending any credentials.
  requirePrivateOutput(process.env.DOTLOCKER_LOGIN_FD, fstatSync, process.getuid?.());
  const result = await new PlutoClient({ server, token: "" }).login(
    email,
    password,
    org,
    process.env.DOTLOCKER_TOTP ?? process.env.PLUTO_TOTP,
  );
  if (typeof result?.token !== "string" || !result.token || !Number.isSafeInteger(result.expiresAt))
    throw new ConflictError("invalid login response");
  writeFileSync(3, result.token);
  return { expiresAt: result.expiresAt };
}

export const clientCommands: ReadonlyArray<CommandModule<unknown, never>> = [
  command("init", "Create repository configuration without credentials", init, (y) =>
    y
      .option("profile", { type: "string" })
      .option("force", { type: "boolean" })
      .option("dry-run", { type: "boolean" }),
  ),
  command(
    "stage [dir]",
    "Validate and stage local runtime files offline",
    async (args) => stageFiles(await local(args), args.dir, args.out),
    (y) => source(output(y)),
  ),
  command(
    "pull",
    "Activate one verified published snapshot",
    async (args) => pullFiles(await cloud(args), args.out, args.version),
    (y) => pinned(output(y)),
  ),
  command(
    "sync",
    "Activate authorized published runtimes (managed: one only)",
    async (args) => syncFiles(await cloud(args), args.out),
    output,
  ),
  command("exec", "Prepare then run a command without transport credentials", exec, pinned),
  command(
    "push [dir]",
    "Validate, stage and publish with a reviewed parent",
    async (args) => pushFiles(await cloud(args), args.dir, args.expectedVersion),
    (y) => expected(source(y)),
  ),
  command("plan [dir]", "Read-only manifest comparison against the published head", plan, source),
  command(
    "diff <from> <to>",
    "Compare published manifests without downloading contents",
    diff,
    (y) => y.positional("from", { type: "string" }).positional("to", { type: "string" }),
  ),
  command("rollback <ref>", "Append a restore, without changing deployment routes", rollback, (y) =>
    expected(y).positional("ref", { type: "string" }),
  ),
  command("versions", "List authorized published history", async (args) =>
    versionSummaries(await cloud(args)),
  ),
  command("drift", "Compare the prepared candidate with observed process evidence", async (args) =>
    runtimeDrift(await cloud(args)),
  ),
  command("login", "Legacy login to private descriptor 3", login, (y) =>
    y.option("email", { type: "string" }),
  ),
  command("status", "Show redacted runtime status", status),
  command("capabilities", "Probe health and manifest authorization", status),
  command(
    "setup <integration>",
    "Preview read-only integration permissions and configuration",
    async (args) => runtimeSetup(await cloud(args), args.integration!),
    (y) => y.positional("integration", { type: "string", choices: integrations }),
  ),
  command(
    "doctor",
    "Diagnose local runtime selection and missing bindings",
    async (args) => {
      const r = await local(args);
      return {
        ...diagnoseRuntime(r),
        target: runtimeTarget(r),
        required: r.required,
        schema: args.inspectPrepared ? inspectPreparedSchema(r) : undefined,
      };
    },
    (y) =>
      y.option("inspect-prepared", {
        type: "boolean",
        describe: "Report managed .env policy and required names locally without decrypting",
      }),
  ),
];

export function commandFailure(error: unknown) {
  const status = error instanceof PlutoError ? error.status : 500;
  const code =
    error instanceof PlutoError
      ? error.code.replace(/^PLUTO_/, "DOTLOCKER_")
      : "DOTLOCKER_REQUEST_FAILED";
  return {
    code,
    exitCode:
      status === 409
        ? 4
        : status === 401 || status === 403
          ? 3
          : status === 0 || status === 400
            ? 2
            : 1,
  };
}
