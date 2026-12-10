import { transformAsync } from "@babel/core";
import babelPluginReactCompiler from "babel-plugin-react-compiler";
import type { Plugin } from "vite-plus";

export function reactCompiler(): Plugin {
  return {
    name: "react-compiler",
    enforce: "pre",
    transform: {
      filter: { id: /\/tests\/.+\.tsx?$/u },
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
