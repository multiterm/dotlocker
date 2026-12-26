# Workspace lifecycle

Use pnpm 11.4.0 with the repository lockfile and Rune. Setup is a separate frozen install in a clean, authorized build workspace, not an application startup action. This checkout uses an initial shared CLI/schema catalog; pnpm rewrites catalog ranges when packing. The 24-hour release age has only two version-specific Rune exceptions. Grouped update proposals require separate review, including catalog and lockfile changes. Do not assume a dependency upgrade from a passing local build.

From the root with installed dependencies, run each check separately:

```sh
env -i PATH="$PATH" HOME="$HOME" CI=1 NO_COLOR=1 node_modules/.bin/rune test-unit
env -i PATH="$PATH" HOME="$HOME" CI=1 NO_COLOR=1 node_modules/.bin/rune test-contracts
env -i PATH="$PATH" HOME="$HOME" CI=1 NO_COLOR=1 node_modules/.bin/rune test-ui
env -i PATH="$PATH" HOME="$HOME" CI=1 NO_COLOR=1 node_modules/.bin/rune test-storage
env -i PATH="$PATH" HOME="$HOME" CI=1 NO_COLOR=1 node_modules/.bin/rune quality-static
```

`quality-gate` combines static, unit, contracts, browser and storage gates. `quality-playwright` runs the browser suite; `validate-runtime` builds and checks isolated startup. `typecheck`, `lint` and `build` are available independently. Static validation runs the digest-pinned `@sandblocks/cli` 0.8.0 validator under Node in a temporary directory using a [loader compatibility adapter](../quality/sandblocks-validation.mjs), not the Bun launcher or ignored deployment state. Review the bundle and repeat compatibility tests before changing the pin. The offline packed consumer needs the locked dependencies and both EnvX fixtures in pnpm's local store. The browser needs a compatible Chromium. See [storage fixtures](../packages/libs/server/src/db/README.md) and [deployment prerequisites](SANDBLOCKS-DEPLOYMENT.md#independent-checks-and-holds).

Never use release, redeployment, live credential transfer or real migrations as checks. Inspect effective hooks and the independent development sync watcher before editing. Preserve private ignored state. `.worktrees/` is outside source discovery and uploads.
