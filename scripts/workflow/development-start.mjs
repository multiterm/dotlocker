import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** A fresh mutable development instance must never attach to deployed secret storage. */
export function developmentEnvironment(env, root) {
  const result = { ...env };
  for (const key of Object.keys(result)) {
    if (
      [
        "DATABASE_URL",
        "DOTLOCKER_DATABASE_URL",
        "PLUTO_DATABASE_URL",
        "DOTLOCKER_BOOTSTRAP_ARCHIVE_URL",
        "PLUTO_BOOTSTRAP_ARCHIVE_URL",
      ].includes(key) ||
      key.startsWith("DOTLOCKER_S3_")
    )
      delete result[key];
  }
  result.DOTLOCKER_TENANCY_MODE = "enforce";
  result.DOTLOCKER_DATA_DIR = resolve(root, ".sandblocks/development-data");
  result.PLUTO_DATA_DIR = result.DOTLOCKER_DATA_DIR;
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(import.meta.dirname, "../..");
  const env = developmentEnvironment(process.env, root);
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
  const cli = resolve(root, "packages/libs/cli/dist/cli.js");
  process.argv = [process.execPath, cli, "serve"];
  await import(pathToFileURL(cli).href);
}
