import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
const root = resolve(import.meta.dirname, "..");
export default defineConfig({
  root,
  resolve: { alias: { "~webui": resolve(root, "src") } },
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["**/.worktrees/**"],
    environment: "node",
    passWithNoTests: false,
  },
});
