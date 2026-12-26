import { runCli } from "@dotlocker/client";
import { operatorCommands } from "@dotlocker/server";

await runCli(process.argv.slice(2), operatorCommands);
