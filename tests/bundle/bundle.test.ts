import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { build } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";

import { INBOX } from "../../src/core/transfer.ts";

async function bundle(fixture: string): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      minify: true,
      rolldownOptions: {
        input: fileURLToPath(new URL(`fixtures/${fixture}`, import.meta.url)),
        external: ["react", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"],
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

// useQuery also reports an updater that throws, so reportError is no mark of mutation code.
const MUTATION_MARKER = "invalidates";

const INFINITE_MARKER = "getNextPageParam";

const SSR_MARKER = "toSafePoint";

describe("bundle", () => {
  it("measures an app that uses only defineQueries and createQueryClient", async () => {
    const code = await bundle("query-only.ts");
    const bytes = gzipSync(code).length;

    console.log(`query-only.ts: ${bytes} bytes min+gzip`);
    expect(code).not.toContain("react");
    expect(code).not.toContain(MUTATION_MARKER);
    expect(code).not.toContain(INFINITE_MARKER);
    expect(code).not.toContain(SSR_MARKER);
    expect(code).not.toContain(INBOX);
  });

  it("measures an app that sends and receives the cache for SSR", async () => {
    const code = await bundle("with-ssr.ts");
    const bytes = gzipSync(code).length;

    console.log(`with-ssr.ts: ${bytes} bytes min+gzip`);
    expect(code).toContain(SSR_MARKER);
    expect(code).toContain(INBOX);
  });

  it("measures an app that uses an infinite query", async () => {
    const code = await bundle("with-infinite.ts");
    const bytes = gzipSync(code).length;

    console.log(`with-infinite.ts: ${bytes} bytes min+gzip`);
    expect(code).toContain(INFINITE_MARKER);
    expect(code).not.toContain(MUTATION_MARKER);
  });

  it("measures an app that renders useQuery, without React itself or unused features", async () => {
    const code = await bundle("render-use-query.tsx");
    const bytes = gzipSync(code).length;

    console.log(`render-use-query.tsx: ${bytes} bytes min+gzip`);
    expect(code).not.toContain(MUTATION_MARKER);
    expect(code).not.toContain(INFINITE_MARKER);
    expect(code).not.toContain(SSR_MARKER);
    expect(code).not.toContain(INBOX);
  });

  it("drops a defineQueries call whose result is unused", async () => {
    const code = await bundle("unused-definition.ts");

    expect(code).toContain("used-marker");
    expect(code).not.toContain("unused-marker");
  });

  it("drops a defineMutation call whose result is unused, with the mutation code", async () => {
    const code = await bundle("unused-mutation.ts");

    expect(code).toContain("/api/todos/");
    expect(code).not.toContain("POST");
    expect(code).not.toContain(MUTATION_MARKER);
  });

  it("measures an app that uses a mutation", async () => {
    const code = await bundle("with-mutation.ts");
    const bytes = gzipSync(code).length;

    console.log(`with-mutation.ts: ${bytes} bytes min+gzip`);
    expect(code).toContain(MUTATION_MARKER);
  });
});
