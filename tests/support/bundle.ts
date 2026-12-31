import { fileURLToPath } from "node:url";

import { build } from "vite-plus";
import type { Plugin } from "vite-plus";

interface BundleOptions {
  readonly mangleProperties?: boolean;
  readonly plugins?: Plugin[];
}

export async function bundle(
  fixture: string,
  { mangleProperties = false, plugins = [] }: BundleOptions = {}
): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins,
    build: {
      write: false,
      minify: !mangleProperties,
      rolldownOptions: {
        input: fileURLToPath(new URL(`../bundle/fixtures/${fixture}`, import.meta.url)),
        external: ["react", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"],
        output: mangleProperties
          ? { minify: { mangleProps: { include: /_$/u, quoted: true } } }
          : {},
      },
    },
  });

  const outputs = Array.isArray(result) ? result : [result];

  return outputs
    .flatMap((output) => {
      return "output" in output ? output.output : [];
    })
    .flatMap((file) => {
      return file.type === "chunk" ? [file.code] : [];
    })
    .join("");
}
