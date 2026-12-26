import { builtinModules } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import dts from "vite-plugin-dts";
import { packageTypes } from "../../../../configs/package-types";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, "..");
const src = resolve(pkgRoot, "src");

const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
]);

const SHEBANG = "#!/usr/bin/env node";
const SHEBANG_ENTRIES = new Set(["cli"]);

export default defineConfig({
  root: pkgRoot,
  // Use one shared error/contract module across server and client in the combined bundle.
  resolve: { alias: { "@dotlocker/client": resolve(pkgRoot, "../client/src/index.ts") } },
  plugins: [
    dts({
      entryRoot: src,
      include: ["src/**/*.ts"],
      exclude: ["**/*.test.ts", "tests/**", "dist/**"],
      // The runtime alias is build-only; keep declaration imports package-relative.
      aliasesExclude: ["@dotlocker/client"],
      compilerOptions: { declarationMap: false },
      tsconfigPath: resolve(pkgRoot, "tsconfig.json"),
    }),
    packageTypes(pkgRoot, "cli.js", ["shared", "client", "server"]),
  ],
  build: {
    target: "node20",
    outDir: resolve(pkgRoot, "dist"),
    emptyOutDir: true,
    sourcemap: true,
    minify: false,
    lib: {
      formats: ["es"],
      entry: {
        index: resolve(src, "index.ts"),
        cli: resolve(src, "cli.ts"),
        "client/index": resolve(src, "client", "index.ts"),
        "server/index": resolve(src, "server", "index.ts"),
      },
    },
    rollupOptions: {
      // Bundle the workspace libs into the published package; keep third-party
      // and node builtins external.
      external: (id) => {
        if (id.startsWith("@dotlocker/")) return false;
        if (NODE_BUILTINS.has(id) || id.startsWith("node:")) return true;
        if (id.startsWith(".") || id.startsWith("/")) return false;
        return true;
      },
      treeshake: {
        moduleSideEffects: (id) => /[\\/]src[\\/]cli\.ts$/.test(id),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        banner: (chunk) => {
          if (chunk.isEntry && SHEBANG_ENTRIES.has(chunk.name)) {
            return `${SHEBANG}\n`;
          }
          return "";
        },
      },
    },
  },
});
