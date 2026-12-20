import oxfmt from "ultracite/oxfmt";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import { jsPluginSettings, selectJsPlugins } from "ultracite/oxlint/js-plugins";
import react from "ultracite/oxlint/react";
import vitest from "ultracite/oxlint/vitest";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";

import { reactCompiler } from "./tests/support/react-compiler.ts";

const jsPlugins = selectJsPlugins(["react-doctor"]);

export default defineConfig({
  staged: { "!.agents/skills/**": "vp check --fix" },
  test: {
    projects: [
      {
        extends: true,
        test: { name: "node", include: ["tests/{core,bundle,types}/**/*.test.{ts,tsx}"] },
      },
      {
        extends: true,
        test: {
          name: "dom",
          include: ["tests/react/**/*.test.{ts,tsx}"],
          environment: "happy-dom",
          setupFiles: ["tests/support/setup.ts", "tests/react/vitest.setup.ts"],
        },
      },
      {
        extends: true,
        plugins: [reactCompiler()],
        test: {
          name: "react-compiler",
          include: ["tests/react/**/*.test.{ts,tsx}"],
          environment: "happy-dom",
          setupFiles: ["tests/support/setup.ts", "tests/react/vitest.setup.ts"],
        },
      },
      {
        extends: true,
        plugins: [reactCompiler({ include: /\/(?:src|tests)\/.+\.tsx?$/u })],
        test: {
          name: "react-compiler-library",
          include: ["tests/react/**/*.test.{ts,tsx}"],
          environment: "happy-dom",
          setupFiles: ["tests/support/setup.ts", "tests/react/vitest.setup.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "browser",
          include: ["tests/browser/**/*.test.{ts,tsx}"],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium" }],
          },
        },
      },
    ],
  },
  pack: {
    dts: { generator: "tsgo" },
    exports: true,
    minify: {
      compress: false,
      mangle: false,
      codegen: { removeWhitespace: false },
      mangleProps: { include: /_$/u, quoted: true },
    },
  },
  lint: {
    env: core.env,
    extends: [core, react, vitest, jsPlugins, antiSlop],
    ignorePatterns: [...core.ignorePatterns, ".agents/skills/**"],
    jsPlugins: jsPlugins.jsPlugins,
    options: { typeAware: true, typeCheck: true },
    rules: {
      "func-style": "off",
      "arrow-body-style": ["error", "always"],
      "anti-slop/no-unknown-parameters": "off",
      "anti-slop/no-unknown-returns": "off",
    },
    settings: jsPluginSettings,
  },
  fmt: {
    ...oxfmt,
    ignorePatterns: [...oxfmt.ignorePatterns, ".agents/skills/**"],
    printWidth: 100,
    objectWrap: "collapse",
  },
});
