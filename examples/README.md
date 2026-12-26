# Dotlocker examples

Use the [packed consumer test](../tests/packed-consumer.test.mjs) for an isolated synthetic round trip. The root `test-contracts` Rune task builds fresh packages and runs it with temporary storage. It needs the dependencies and EnvX fixtures in the offline pnpm store.

[`file-sync/run.sh`](./file-sync/run.sh) is a **read-only plan**, not an automatic upload or deployment. Run only inside an authorized, trusted workspace with a reviewed Dotlocker config, a private `DOTLOCKER_TOKEN` and the selected `DOTLOCKER_RUNTIME`. Pass a directory of already encrypted inputs, never keys or plaintext. The plan contacts the configured service to read the head. It does not publish or write the target. See [the CLI guide](../packages/libs/cli/README.md) for separate, reviewed changes.
