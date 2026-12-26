import yargs, { type CommandModule } from "yargs";
import { ConfigError } from "@dotlocker/shared";
import { clientCommands, commandFailure } from "./cli.js";

const hints: Record<string, string> = {
  DOTLOCKER_CONFIG_MISSING: "Check --config, the namespace and required environment bindings.",
  DOTLOCKER_CONFIG_INVALID: "Check the repository runtime mapping, selectors and paths.",
  DOTLOCKER_INVALID_PATH: "Check the manifest, version reference and ciphertext policy.",
  DOTLOCKER_NOT_FOUND: "Check the selected namespace and published version.",
  DOTLOCKER_FORBIDDEN: "Request the required read or write permission for this runtime.",
  DOTLOCKER_INVALID_TOKEN: "Check the scoped DOTLOCKER_TOKEN binding.",
  DOTLOCKER_TOKEN_EXPIRED: "Ask the owner to replace the expired credential.",
  DOTLOCKER_TOKEN_REVOKED: "Ask the owner for an active scoped credential.",
  DOTLOCKER_CONFLICT: "Review the head, manifest and local files again before retrying.",
};

/** Both binaries use the same parser. Never let yargs print argv, thrown values or stacks. */
export async function runCli(
  argv: string[],
  operators: readonly CommandModule<unknown, never>[] = [],
) {
  const delimiter = argv.indexOf("--");
  const options = delimiter < 0 ? argv : argv.slice(0, delimiter);
  try {
    const parser = yargs(argv)
      .scriptName("dotlocker")
      .usage("$0 <command> [options]")
      .parserConfiguration({ "parse-positional-numbers": false, "populate--": true })
      .strict()
      .demandCommand(1)
      .help()
      .alias("help", "h")
      .version()
      .alias("version", "V")
      .showHelpOnFail(false)
      .exitProcess(false)
      .fail((_message, error) => {
        throw error ?? new ConfigError("PLUTO_CONFIG_INVALID", "invalid command arguments");
      });
    for (const command of [...operators, ...clientCommands]) parser.command(command);
    await parser.parseAsync();
  } catch (error) {
    const { code, exitCode } = commandFailure(error);
    const hint = hints[code] ?? "Check the service and permissions; use --help for usage.";
    const json = options.includes("--json") || options.includes("--json=true");
    process.stderr.write(
      (json ? JSON.stringify({ error: code, exitCode }) : `error [${code}]: ${hint}`) + "\n",
    );
    process.exitCode = exitCode;
  }
}
