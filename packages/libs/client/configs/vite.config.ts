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

export default defineConfig({
  root: pkgRoot,
  plugins: [
    dts({
      entryRoot: src,
      include: ["src/**/*.ts"],
      exclude: ["**/*.test.ts", "tests/**", "dist/**"],
      compilerOptions: { declarationMap: false },
      tsconfigPath: resolve(pkgRoot, "tsconfig.json"),
    }),
    packageTypes(pkgRoot, "bin.js", ["shared"]),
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
        bin: resolve(src, "bin.ts"),
      },
    },
    rollupOptions: {
      external: (id) => {
        if (id === "@dotlocker/shared") return false;
        if (NODE_BUILTINS.has(id) || id.startsWith("node:")) return true;
        if (id.startsWith(".") || id.startsWith("/")) return false;
        return true;
      },
      output: {
        banner: (chunk) => (chunk.isEntry && chunk.name === "bin" ? "#!/usr/bin/env node\n" : ""),
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
      },
    },
  },
});
