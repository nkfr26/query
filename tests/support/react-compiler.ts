import { transformSync } from "oxc-transform-react";
import type { Plugin } from "vite-plus";

export function reactCompiler(): Plugin {
  return {
    name: "react-compiler",
    enforce: "pre",
    transform: {
      filter: { id: /\/tests\/.+\.tsx?$/u },
      handler(code, id) {
        const result = transformSync(id, code, {
          reactCompiler: { panicThreshold: "all_errors" },
          sourcemap: true,
        });

        if (result.fatal) {
          const messages = result.errors.map((error) => {
            return error.codeframe === null
              ? error.message
              : `${error.message}\n${error.codeframe}`;
          });

          throw new Error(messages.join("\n\n"));
        }

        return { code: result.code, map: result.map ?? null };
      },
    },
  };
}
