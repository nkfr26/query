import path from "node:path";

import type { Plugin } from "vite-plus";

const root = path.resolve(import.meta.dirname, "../..");
const srcIndex = path.resolve(root, "src/index.ts");
const distIndex = path.resolve(root, "dist/index.mjs");

export function aliasSrcToDist(): Plugin {
  return {
    name: "alias-src-to-dist",
    enforce: "pre",
    resolveId(source, importer) {
      if (
        importer !== undefined &&
        source.startsWith(".") &&
        path.resolve(path.dirname(importer), source) === srcIndex
      ) {
        return distIndex;
      }

      return null;
    },
  };
}
