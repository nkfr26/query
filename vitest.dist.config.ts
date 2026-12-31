import { defineConfig } from "vite-plus/test/config";

import { aliasSrcToDist } from "./tests/support/alias-src-to-dist.ts";

export default defineConfig({
  plugins: [aliasSrcToDist()],
  test: {
    include: ["tests/**/*.oracle.test.{ts,tsx}", "tests/package/**/*.test.ts"],
    environment: "node",
    setupFiles: ["tests/support/setup.ts"],
  },
});
