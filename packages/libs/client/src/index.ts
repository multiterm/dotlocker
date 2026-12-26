// #region -- Client public surface -------------------------

export {
  resolveClient,
  resolveFramework,
  discoverConfigFile,
  discoverLocalSecretFile,
  loadConfigFile,
  loadConfigFileAsync,
  loadLocalSecretFile,
  defineConfig,
  clientConfigSchema,
} from "./config.js";
export type {
  ClientConfig,
  LocalSecretConfig,
  ResolvedClient,
  ResolvedFramework,
  CliFlags,
  Source,
  ResolveOptions,
} from "./config.js";

export { PlutoClient } from "./http.js";
export type { ClientCredentials, ResolveResponse, LoginResponse } from "./http.js";

export { clientCommands, commandFailure } from "./cli.js";
export { runCli } from "./command-line.js";
export {
  diagnoseRuntime,
  inspectPreparedSchema,
  runtimeSetup,
  runtimeStatus,
  versionSummaries,
  compareReleases,
  runtimeDrift,
} from "./diagnostics.js";
export { integrationSetup, integrations, type Integration } from "@dotlocker/shared";
export { preparedRuntime } from "./activation.js";
export {
  pullFiles,
  pushFiles,
  syncFiles,
  stageFiles,
  verifyManifest,
  resolveRef,
} from "./transfer.js";
export {
  diffManifests,
  resolveVersion,
  deploymentState,
  preparationSchema,
  runningSchema,
  readOnlyDeployment,
} from "@dotlocker/shared";
export type { Preparation, RunningEvidence, DeploymentState } from "@dotlocker/shared";
export type {
  RuntimeScope,
  RuntimeVersion,
  RuntimeVersionFile,
  ManifestDiff,
} from "@dotlocker/shared";

// #endregion ------------------------------------------------
