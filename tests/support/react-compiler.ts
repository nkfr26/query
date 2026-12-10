import { transformAsync } from "@babel/core";
import babelPluginReactCompiler from "babel-plugin-react-compiler";
import type { Plugin } from "vite-plus";

export function reactCompiler({ include = /\/tests\/.+\.tsx?$/u } = {}): Plugin {
  return {
    // Vitest keys its module cache on plugin names, not their options
    name: `react-compiler ${include.source}`,
    enforce: "pre",
    transform: {
      filter: { id: include },
      async handler(code, id) {
        const result = await transformAsync(code, {
          filename: id,
          babelrc: false,
          configFile: false,
          sourceMaps: true,
          parserOpts: { plugins: ["typescript", "jsx"] },
          plugins: [[babelPluginReactCompiler, { panicThreshold: "all_errors" }]],
        });

        if (result === null || result.code === null) {
          return null;
        }

        return { code: result.code, map: result.map === null ? null : JSON.stringify(result.map) };
      },
    },
  };
}
