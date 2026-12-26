// This file runs only in the disposable consumer. EnvX, not Dotlocker, owns keys
// and decrypted values. No retrieval credentials are available at application start.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  preparedRuntime,
  resolveFramework,
  preparationSchema,
  runningSchema,
} from "@dotlocker/client";

try {
  const config = await resolveFramework({ cwd: process.cwd(), flags: {}, prompt: null });
  const snapshot = preparedRuntime(config, process.env.REVIEWED_VERSION);
  if (config.token || Object.keys(process.env).some((k) => /(?:TOKEN|SECRET|PRIVATE_KEY)/.test(k)))
    throw Error();
  if (snapshot.names.some((k) => Object.hasOwn(process.env, k))) throw Error();
  const { envx, isEncrypted } = await import(process.env.FIXTURE_ENVX);
  envx({ ...snapshot.envx, envKeysFile: resolve("consumer.keys") });
  // `required` alone does not detect an undecrypted envelope in these releases.
  if (snapshot.names.some((k) => !process.env[k] || isEncrypted(process.env[k]))) throw Error();
  if (process.env.CASCADE_MARKER || process.env.NODE_ENV !== "production") throw Error();
  if (createHash("sha256").update(process.env.EXAMPLE).digest("hex") !== process.env.FIXTURE_DIGEST)
    throw Error();
  const checked = preparedRuntime(config, snapshot.version);
  if (checked.sha256 !== snapshot.sha256 || checked.preparedAt !== snapshot.preparedAt)
    throw Error();
  const prepared = preparationSchema.parse({
    org: config.org,
    repo: config.repo,
    runtime: config.runtime,
    version: snapshot.version,
    sha256: snapshot.sha256,
    preparedAt: snapshot.preparedAt,
    revision: process.env.SOURCE_REVISION,
    candidate: process.env.CANDIDATE_ID,
  });
  const loadedAt = Date.now();
  console.log(
    "running:" +
      JSON.stringify(runningSchema.parse({ ...prepared, loadedAt, observedAt: Date.now() })),
  );
} catch {
  process.stderr.write("Consumer startup validation failed\n");
  process.exitCode = 1;
}
