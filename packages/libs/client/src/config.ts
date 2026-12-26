// #region -- Client config resolution ----------------------

import { existsSync, readFileSync, lstatSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, resolve } from "node:path";
import { createJiti } from "jiti";
import { z } from "zod";
import { clientNamePattern as NAME_RE, ConfigError } from "@dotlocker/shared";

export const clientConfigSchema = z.object({
  server: z.string().optional(),
  org: z
    .string()
    .regex(/^[a-z][a-z0-9-]{1,62}$/, "invalid org name")
    .optional(),
  repo: z.string().regex(NAME_RE, "invalid repo name").optional(),
  runtime: z.string().regex(NAME_RE, "invalid runtime name").optional(),
  targetDir: z.string().optional(),
  autoDetect: z.boolean().optional(),
  runtimeMap: z.record(z.string().regex(NAME_RE), z.string().regex(NAME_RE)).optional(),
  profile: z.enum(["sandblocks", "local"]).optional(),
  required: z.array(z.string().regex(/^[A-Za-z_]\w*$/)).optional(),
  token: z
    .never({
      error: "'token' must not be set in config files; use a private DOTLOCKER_TOKEN binding",
    })
    .optional(),
});

export type ClientConfig = z.infer<typeof clientConfigSchema>;

export const localSecretSchema = z.object({
  server: z.string().optional(),
  org: z.string().optional(),
  repo: z.string().optional(),
  runtime: z.string().optional(),
  targetDir: z.string().optional(),
  token: z.string().optional(),
});

export type LocalSecretConfig = z.infer<typeof localSecretSchema>;

export interface ResolvedFramework {
  readonly server?: string;
  readonly token?: string;
  readonly org: string;
  readonly repo: string;
  readonly runtime: string;
  readonly targetDir: string;
  readonly managed?: boolean;
  readonly required?: readonly string[];
  readonly workspace?: string;
  /** Known runtime names used to avoid uploading other runtime directories. */
  readonly runtimeNames: readonly string[];
  readonly sources: Partial<Record<ResolvedFields, Source>>;
}

export interface ResolvedClient extends ResolvedFramework {
  readonly server: string;
  readonly token: string;
  readonly sources: Readonly<Record<ResolvedFields, Source>>;
}

export type Source = "flag" | "env" | "config" | "prompt" | "default";
type RequiredFields = "server" | "token" | "org" | "repo";
type ResolvedFields = RequiredFields | "runtime" | "targetDir";

export type FieldName = ResolvedFields;

export interface CliFlags {
  readonly server?: string;
  readonly token?: string;
  readonly org?: string;
  readonly repo?: string;
  readonly runtime?: string;
  readonly targetDir?: string;
  readonly config?: string;
}

export interface ConfigDiscoveryOptions {
  readonly cwd: string;
  readonly configPath?: string;
  readonly stopAt?: string;
}

export function discoverConfigFile(opts: ConfigDiscoveryOptions): string | null {
  if (opts.configPath !== undefined) {
    const abs = isAbsolute(opts.configPath) ? opts.configPath : resolve(opts.cwd, opts.configPath);
    if (!existsSync(abs) || !lstatSync(abs).isFile())
      throw new ConfigError(
        "PLUTO_CONFIG_MISSING",
        `explicit configuration not found: ${abs}`,
        "config",
      );
    return abs;
  }
  const candidates = [
    "dotlocker.config.ts",
    "dotlocker.config.mjs",
    "dotlocker.config.js",
    "dotlocker.config.json",
    ".locker.json",
    // Legacy Pluto names remain readable for one migration cycle.
    "pluto.config.ts",
    "pluto.config.mjs",
    "pluto.config.js",
    "pluto.config.json",
    ".pluto.json",
  ];
  let dir = resolve(opts.cwd);
  for (let i = 0; i < 32; i++) {
    for (const base of [dir, resolve(dir, "config")]) {
      if (lstatSync(base, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
      for (const c of candidates) {
        const p = resolve(base, c);
        if (existsSync(p) && lstatSync(p).isFile()) return p;
      }
    }
    if (
      dir === opts.stopAt ||
      existsSync(resolve(dir, ".git")) ||
      existsSync(resolve(dir, "pnpm-workspace.yaml"))
    )
      break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function discoverLocalSecretFile(cwd: string): string | null {
  let dir = resolve(cwd);
  for (let i = 0; i < 32; i++) {
    for (const name of [".locker.local.json", ".locker", ".pluto.local.json", ".pluto"]) {
      const p = resolve(dir, name);
      if (existsSync(p) && lstatSync(p).isFile()) return p;
    }
    if (existsSync(resolve(dir, ".git")) || existsSync(resolve(dir, "pnpm-workspace.yaml"))) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function loadLocalSecretFile(path: string): LocalSecretConfig {
  try {
    const parsed = localSecretSchema.safeParse(JSON.parse(readFileSync(path, "utf-8")));
    if (!parsed.success) throw parsed.error;
    return parsed.data;
  } catch (err: unknown) {
    if (err instanceof z.ZodError) {
      const first = err.issues[0];
      throw new ConfigError(
        "PLUTO_CONFIG_INVALID",
        `${path}: ${first.path.join(".")}: ${first.message}`,
        first.path.join("."),
      );
    }
    throw new ConfigError("PLUTO_CONFIG_INVALID", `failed to parse '${path}'`);
  }
}

export function loadConfigFile(path: string): ClientConfig {
  if (extname(path) !== ".json") {
    throw new ConfigError(
      "PLUTO_CONFIG_INVALID",
      `'${path}' is a ${extname(path)} config; use loadConfigFileAsync() or resolveClient()`,
    );
  }
  try {
    return parseConfigObject(path, JSON.parse(readFileSync(path, "utf-8")));
  } catch (err: unknown) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError("PLUTO_CONFIG_INVALID", `failed to parse '${path}'`);
  }
}

export async function loadConfigFileAsync(path: string): Promise<ClientConfig> {
  let raw: unknown;
  try {
    const ext = extname(path);
    raw =
      ext === ".ts" || ext === ".js" || ext === ".mjs"
        ? await createJiti(import.meta.url).import(path, { default: true })
        : JSON.parse(readFileSync(path, "utf-8"));
  } catch (err: unknown) {
    throw new ConfigError("PLUTO_CONFIG_INVALID", `failed to load '${path}'`);
  }
  return parseConfigObject(path, raw);
}

function parseConfigObject(path: string, raw: unknown): ClientConfig {
  const parsed = clientConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new ConfigError(
      "PLUTO_CONFIG_INVALID",
      `${path}: ${first.path.join(".")}: ${first.message}`,
      first.path.join("."),
    );
  }
  return parsed.data;
}

export interface ResolveOptions {
  readonly flags: CliFlags;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly prompt?:
    | ((field: RequiredFields, current: Partial<Record<ResolvedFields, string>>) => Promise<string>)
    | null;
}

export async function resolveClient(opts: ResolveOptions): Promise<ResolvedClient> {
  const resolved = await resolveFramework(opts, true);
  return resolved as ResolvedClient;
}

export async function resolveFramework(
  opts: ResolveOptions,
  requireCloud = false,
): Promise<ResolvedFramework> {
  const env = opts.env ?? process.env;
  const configPath = discoverConfigFile({ cwd: opts.cwd, configPath: opts.flags.config });
  const fileConfig = configPath ? await loadConfigFileAsync(configPath) : {};
  const managed =
    fileConfig.profile === "sandblocks" ||
    env.SANDBLOCKS_RUNTIME !== undefined ||
    env.SANDBLOCKS_ENVIRONMENT !== undefined;
  const root = configPath ? dirname(configPath) : resolve(opts.cwd);
  const workspace = basename(root) === "config" && configPath ? dirname(root) : root;
  const localSecretPath = managed ? null : discoverLocalSecretFile(opts.cwd);
  const localSecret = localSecretPath ? loadLocalSecretFile(localSecretPath) : {};

  const sources: Partial<Record<ResolvedFields, Source>> = {};
  const out: Partial<Record<ResolvedFields, string>> = {};

  for (const field of ["server", "token", "org", "repo"] as const) {
    const fromFlag = opts.flags[field];
    if (fromFlag) {
      out[field] = fromFlag;
      sources[field] = "flag";
      continue;
    }
    const envName = `DOTLOCKER_${field.toUpperCase()}`;
    const legacyEnvName = `PLUTO_${field.toUpperCase()}`;
    const fromEnv = env[envName] ?? env[legacyEnvName];
    if (fromEnv) {
      out[field] = fromEnv;
      sources[field] = "env";
      continue;
    }
    const fromConfig = fileConfig[field];
    if (field !== "token" && fromConfig) {
      out[field] = fromConfig;
      sources[field] = "config";
      continue;
    }
    const fromLocal = localSecret[field];
    if (fromLocal) {
      out[field] = fromLocal;
      sources[field] = "config";
      continue;
    }
    if (field === "server" || field === "token") {
      if (!requireCloud) continue;
    }
    if (field === "org") {
      out.org = "local";
      sources.org = "default";
      continue;
    }
    if (field === "repo") {
      out.repo = basename(opts.cwd);
      sources.repo = "default";
      continue;
    }
    if (opts.prompt) {
      const v = await opts.prompt(field, out);
      if (!v) throw new ConfigError("PLUTO_CONFIG_MISSING", `field '${field}' is required`, field);
      out[field] = v;
      sources[field] = "prompt";
      continue;
    }
    throw new ConfigError(
      "PLUTO_CONFIG_MISSING",
      field === "token"
        ? "A private DOTLOCKER_TOKEN binding is required"
        : `field '${field}' is required (set --${field}, DOTLOCKER_${field.toUpperCase()}, or add to ${configPath ?? "dotlocker.config.json"})`,
      field,
    );
  }

  const detectedRuntime = managed
    ? managedRuntime(fileConfig, env, opts.flags)
    : detectRuntime(fileConfig, env);
  const runtime =
    opts.flags.runtime ??
    env.DOTLOCKER_RUNTIME ??
    env.PLUTO_RUNTIME ??
    fileConfig.runtime ??
    localSecret.runtime ??
    detectedRuntime ??
    "default";
  if (
    !NAME_RE.test(runtime) ||
    (sources.repo !== "default" && !NAME_RE.test(out.repo!)) ||
    !/^[a-z][a-z0-9-]{1,62}$/.test(out.org!)
  )
    throw new ConfigError("PLUTO_CONFIG_INVALID", "invalid runtime namespace");
  if (managed && (sources.org === "default" || sources.repo === "default"))
    throw new ConfigError("PLUTO_CONFIG_MISSING", "managed runtime requires org and repo");
  out.runtime = runtime;
  sources.runtime = opts.flags.runtime
    ? "flag"
    : env.DOTLOCKER_RUNTIME || env.PLUTO_RUNTIME
      ? "env"
      : fileConfig.runtime || localSecret.runtime || detectedRuntime
        ? "config"
        : "default";

  const targetDir =
    opts.flags.targetDir ??
    env.DOTLOCKER_TARGET_DIR ??
    env.PLUTO_TARGET_DIR ??
    fileConfig.targetDir ??
    localSecret.targetDir ??
    ".locker";
  out.targetDir =
    managed || (configPath && resolve(opts.cwd) !== workspace && !opts.flags.targetDir)
      ? resolve(workspace, targetDir)
      : targetDir;
  sources.targetDir = opts.flags.targetDir
    ? "flag"
    : env.DOTLOCKER_TARGET_DIR || env.PLUTO_TARGET_DIR
      ? "env"
      : fileConfig.targetDir || localSecret.targetDir
        ? "config"
        : "default";

  return {
    server: out.server,
    token: out.token,
    org: out.org!,
    repo: out.repo!,
    runtime: out.runtime!,
    targetDir: out.targetDir!,
    managed,
    workspace,
    required: fileConfig.required ?? [],
    runtimeNames: runtimeNames(fileConfig, out.runtime!),
    sources,
  };
}

function runtimeNames(config: ClientConfig, current: string): readonly string[] {
  return Array.from(
    new Set(
      [
        "default",
        "dev",
        "prod",
        "local",
        "preview",
        "pre",
        "development",
        "production",
        "staging",
        current,
        ...Object.values(config.runtimeMap ?? {}),
      ].filter((v) => NAME_RE.test(v)),
    ),
  ).sort();
}

function managedRuntime(config: ClientConfig, env: NodeJS.ProcessEnv, flags: CliFlags): string {
  const map = config.runtimeMap;
  if (!map || new Set(Object.values(map)).size !== Object.keys(map).length)
    throw new ConfigError(
      "PLUTO_CONFIG_INVALID",
      "managed runtime requires a unique repository runtimeMap",
    );
  const selectors = [
    env.SANDBLOCKS_RUNTIME,
    env.SANDBLOCKS_ENVIRONMENT,
    env.DOTLOCKER_RUNTIME_ENV,
    env.PLUTO_RUNTIME_ENV,
  ];
  const explicit = [
    flags.runtime,
    env.DOTLOCKER_RUNTIME,
    env.PLUTO_RUNTIME,
    config.runtime,
    env.ENVX_ENV,
    env.ENVX_RUNTIME,
  ];
  const selector = selectors.find((v) => v !== undefined);
  const runtime =
    selector !== undefined ? Object.hasOwn(map, selector) && map[selector] : explicit.find(Boolean);
  if (!runtime || !Object.values(map).includes(runtime))
    throw new ConfigError("PLUTO_CONFIG_INVALID", "missing or unknown managed runtime");
  if (
    selectors.some((v) => v !== undefined && map[v] !== runtime) ||
    explicit.some((v) => v !== undefined && v !== runtime)
  )
    throw new ConfigError("PLUTO_CONFIG_INVALID", "managed runtime conflict");
  return runtime;
}

function detectRuntime(config: ClientConfig, env: NodeJS.ProcessEnv): string | null {
  if (config.autoDetect === false) return null;
  const raw = env.DOTLOCKER_RUNTIME_ENV ?? env.PLUTO_RUNTIME_ENV ?? env.NODE_ENV;
  if (!raw) return null;
  const defaults: Record<string, string> = {
    production: "prod",
    development: "dev",
    local: "local",
    preview: "preview",
  };
  const mapped = config.runtimeMap?.[raw] ?? defaults[raw] ?? raw;
  return NAME_RE.test(mapped) ? mapped : null;
}

export function defineConfig(config: ClientConfig): ClientConfig {
  return config;
}

// #endregion ------------------------------------------------
