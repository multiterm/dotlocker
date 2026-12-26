import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Plugin } from "vite";

/** Ship the declaration graph for inlined workspace packages, not private workspace imports. */
export function packageTypes(root: string, bin: string, libraries: string[]): Plugin {
  const out = join(root, "dist");
  function emit(source: string, dest: string) {
    for (const item of readdirSync(source, { withFileTypes: true })) {
      const path = join(source, item.name);
      const file = join(dest, item.name);
      if (item.isDirectory()) {
        if (item.name !== "internal") emit(path, file);
      } else if (item.isFile() && item.name.endsWith(".d.ts")) {
        const contents = readFileSync(path, "utf8")
          .replace(/^\/\/# sourceMappingURL=.*$/gm, "")
          .replace(
            /(['"])(?:@dotlocker\/([a-z-]+)|\.\/internal\/([a-z-]+)\/index\.js)\1/g,
            (_, quote, workspaceName, embeddedName) => {
              const name = workspaceName ?? embeddedName;
              if (!libraries.includes(name))
                throw new Error(`unbundled @dotlocker/${name} declaration`);
              const local = relative(dirname(file), join(out, "internal", name, "index.js"))
                .split(sep)
                .join("/");
              return `${quote}${local.startsWith(".") ? "" : "./"}${local}${quote}`;
            },
          );
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, contents);
      }
    }
  }
  return {
    name: "dotlocker-package-types",
    apply: "build",
    closeBundle() {
      emit(out, out);
      for (const lib of libraries)
        emit(resolve(root, "..", lib, "dist"), join(out, "internal", lib));
      chmodSync(join(out, bin), 0o755);
    },
  };
}
