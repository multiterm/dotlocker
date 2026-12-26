import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Setup is an installer, never a deployment or a credential-bearing service.
// Filter before starting Corepack: pnpm lifecycle hooks and Rune load before tests.
export function qualityStep(step, { PATH, HOME }) {
  if (!["setup", "quality-static", "build", "validate-runtime"].includes(step))
    throw new Error("Unknown workspace validation step");
  const command = step === "setup" ? ["install", "--frozen-lockfile"] : ["exec", "rune", step];
  return { argv: ["corepack", "pnpm", ...command], env: { PATH, HOME, CI: "1", NO_COLOR: "1" } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const {
    argv: [command, ...args],
    env,
  } = qualityStep(process.argv[2], process.env);
  const result = spawnSync(command, args, {
    cwd: resolve(import.meta.dirname, "../.."),
    env,
    stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
}
