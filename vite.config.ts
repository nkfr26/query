import oxfmt from "ultracite/oxfmt";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import { jsPluginSettings, selectJsPlugins } from "ultracite/oxlint/js-plugins";
import react from "ultracite/oxlint/react";
import vitest from "ultracite/oxlint/vitest";
import { defineConfig } from "vite-plus";

const jsPlugins = selectJsPlugins(["react-doctor"]);

export default defineConfig({
  staged: { "*": "vp check --fix" },
  pack: {
    deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true,
    },
    dts: { generator: "tsgo" },
    exports: true,
  },
  lint: {
    env: core.env,
    extends: [core, react, vitest, jsPlugins, antiSlop],
    ignorePatterns: core.ignorePatterns,
    jsPlugins: jsPlugins.jsPlugins,
    options: { typeAware: true, typeCheck: true },
    rules: { "func-style": "off", "arrow-body-style": ["error", "always"] },
    settings: jsPluginSettings,
  },
  fmt: { ...oxfmt, printWidth: 100, objectWrap: "collapse" },
});
