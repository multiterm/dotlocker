// One-shot administrator operation, never part of a Sandblocks build or startup.
import { createRequire } from "node:module";
import { assertDevelopmentDatabase } from "./development-start.mjs";

try {
  const env = process.env;
  if (
    process.argv.length !== 3 ||
    process.argv[2] !== "--confirm-empty-development" ||
    env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ||
    Object.keys(env).some((key) =>
      /^(?:SANDBLOCKS_|PG[A-Z]|DOTLOCKER_S3_|(?:PLUTO_|DOTLOCKER_)?DATABASE_URL$)/.test(key),
    )
  )
    throw new Error("Expected a separate administrator session");
  const url = env.DOTLOCKER_MIGRATION_DATABASE_URL;
  assertDevelopmentDatabase(url, "dotlocker_dev_owner");
  const { developmentPostgresTls, initializeDevelopmentPostgres } =
    await import("../../packages/libs/server/dist/index.js");
  const require = createRequire(
    new URL("../../packages/libs/server/package.json", import.meta.url),
  );
  const sql = require("postgres")(url, {
    ssl: developmentPostgresTls(url),
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
  });
  try {
    await initializeDevelopmentPostgres(sql);
  } finally {
    await sql.end({ timeout: 2 });
  }
  console.log("Initialized development schema. Verify separate service privileges and storage.");
} catch {
  console.error(
    "Development initialization not confirmed. Inspect target and schema before retrying.",
  );
  process.exitCode = 1;
}
