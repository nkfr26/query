import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { build } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";

import { INBOX } from "../../src/core/transfer.ts";

async function bundle(fixture: string, mangleProperties = false): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      minify: !mangleProperties,
      rolldownOptions: {
        input: fileURLToPath(new URL(`fixtures/${fixture}`, import.meta.url)),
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

const MUTATION_MARKER = "invalidates";

const INFINITE_MARKER = "getNextPageParam";

const SSR_MARKER = "toSafePoint_";

const FETCHING_MARKER = "scope_";

const HYDRATION_MARKER = "received_";

const OPTIMISTIC_MARKER = "layers_";

const FOCUS_MARKER = "visibilitychange";

function presentMarkers(code: string, markers: readonly string[]): string[] {
  return markers.filter((marker) => {
    return code.includes(marker);
  });
}

describe("bundle", () => {
  it("measures an app that uses only defineQueries and createQueryClient", async () => {
    const code = await bundle("query-only.ts");
    const bytes = gzipSync(code).length;

    console.log(`query-only.ts: ${bytes} bytes min+gzip`);
    expect(
      presentMarkers(code, [
        "react",
        MUTATION_MARKER,
        INFINITE_MARKER,
        SSR_MARKER,
        INBOX,
        FETCHING_MARKER,
        HYDRATION_MARKER,
        OPTIMISTIC_MARKER,
        FOCUS_MARKER,
      ])
    ).toStrictEqual([]);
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
    expect(
      presentMarkers(code, [
        MUTATION_MARKER,
        INFINITE_MARKER,
        SSR_MARKER,
        INBOX,
        FETCHING_MARKER,
        HYDRATION_MARKER,
        OPTIMISTIC_MARKER,
      ])
    ).toStrictEqual([]);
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

  it("mangles every trailing-underscore internal property and shrinks the bundle", async () => {
    const unmangled = await bundle("render-use-query.tsx");
    const mangled = await bundle("render-use-query.tsx", true);

    console.log(`render-use-query.tsx (mangled): ${gzipSync(mangled).length} bytes min+gzip`);
    expect(mangled).not.toMatch(/\.[A-Za-z]\w*_\b|"[A-Za-z]\w*_"/u);
    expect(gzipSync(mangled).length).toBeLessThan(gzipSync(unmangled).length);
  });
});
