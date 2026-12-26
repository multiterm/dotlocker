#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  compareReleases,
  diagnoseRuntime,
  discoverConfigFile,
  PlutoClient,
  resolveClient,
  resolveFramework,
  runtimeDrift,
  runtimeStatus,
  versionSummaries,
  type ResolvedClient,
} from "@dotlocker/dotlocker/client";
import { z } from "zod";

const server = new McpServer({ name: "pluto-mcp", version: "0.1.0" });
const cwd = realpathSync(process.cwd());
const options = {
  cwd: z.string().optional(),
  config: z.string().optional(),
  runtime: z.string().optional(),
};
type Selection = z.infer<z.ZodObject<typeof options>>;
function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

// A stdio caller can choose a runtime, not redirect credentials or select a JS loader.
function configuration(args: Selection) {
  const config = discoverConfigFile({ cwd, configPath: process.env.DOTLOCKER_MCP_CONFIG });
  if (args.cwd !== undefined && realpathSync(args.cwd) !== cwd) throw new Error();
  if (
    args.config !== undefined &&
    (!config || realpathSync(resolve(cwd, args.config)) !== realpathSync(config))
  )
    throw new Error();
  return { cwd, flags: { config: config ?? undefined, runtime: args.runtime }, prompt: null };
}
async function inspect(read: () => Promise<unknown>) {
  try {
    return text(await read());
  } catch {
    // Raw SDK/loader errors can contain URLs, local paths and remote messages.
    return { ...text({ error: "DOTLOCKER_METADATA_UNAVAILABLE" }), isError: true };
  }
}
function metadata(args: Selection, read: (r: ResolvedClient) => Promise<unknown>) {
  return inspect(async () => read(await resolveClient(configuration(args))));
}
server.tool(
  "pluto_status",
  "Resolve local Pluto namespace metadata, without credentials.",
  options,
  (args) =>
    metadata(args, async (r) => {
      new PlutoClient(r); // Validate the configured server before projecting its origin.
      return {
        org: r.org,
        repo: r.repo,
        runtime: r.runtime,
        server: new URL(r.server).origin,
        managed: r.managed,
      };
    }),
);
server.tool(
  "pluto_runtime_files",
  "List authorized runtime paths. No file contents are returned.",
  options,
  (args) =>
    metadata(args, async (r) => {
      const { org, repo, runtime } = r;
      const { files } = await new PlutoClient(r).resolve(org, repo, runtime);
      return { org, repo, runtime, files };
    }),
);
server.tool(
  "pluto_doctor",
  "Check local selection, target safety and missing bindings without contacting a server.",
  options,
  (args) => inspect(async () => diagnoseRuntime(await resolveFramework(configuration(args)))),
);
server.tool(
  "pluto_health",
  "Check liveness and authorized head metadata, not activation or write access.",
  options,
  (args) =>
    metadata(args, async (r) => {
      const report = await runtimeStatus(r);
      return {
        namespace: report.namespace,
        managed: report.managed,
        healthy: report.healthy,
        head: report.head,
        access: report.access,
      };
    }),
);
server.tool(
  "pluto_history",
  "List authorized immutable versions, parent and restore links without actor or file data.",
  options,
  (args) => metadata(args, async (r) => ({ versions: await versionSummaries(r) })),
);
server.tool(
  "pluto_diff",
  "Compare two authorized manifest references. Returns changed paths, not contents.",
  {
    ...options,
    from: z.string(),
    to: z.string(),
  },
  (args) => metadata(args, (r) => compareReleases(r, args.from, args.to)),
);
server.tool(
  "pluto_drift",
  "Compare candidate and running evidence. Missing evidence is unknown even if the API is healthy.",
  options,
  (args) => metadata(args, runtimeDrift),
);
await server.connect(new StdioServerTransport());
