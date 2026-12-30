import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "query-docs",
    compatibilityDate: "2026-12-30",
    assets: { htmlHandling: "drop-trailing-slash", notFoundHandling: "404-page" },
  },
});
