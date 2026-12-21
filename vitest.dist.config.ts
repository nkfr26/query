import path from "node:path";

import { defineConfig } from "vite-plus/test/config";

const srcIndex = path.resolve(import.meta.dirname, "src/index.ts");
const distIndex = path.resolve(import.meta.dirname, "dist/index.mjs");

export default defineConfig({
  plugins: [
    {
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
    },
  ],
  test: {
    include: ["tests/**/*.oracle.test.{ts,tsx}"],
    environment: "node",
    setupFiles: ["tests/support/setup.ts"],
  },
});
