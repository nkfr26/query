import { setTimeout as sleep } from "node:timers/promises";
import { runInThisContext } from "node:vm";

import * as fc from "fast-check";
import * as v from "valibot";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { INBOX } from "../../src/core/transfer.ts";
import { defineQueries, injectQueryData } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { parseHtml } from "../support/html-oracle.ts";
import { inOrder } from "../support/in-order.ts";
import { reactBody, reactDocument, ROOT_PREFIX, ROOT_SUFFIX } from "../support/react-html.ts";

const encoder = new TextEncoder();

const numberQueries = defineQueries("numbers", {
  detail: (id: number) => {
    return id;
  },
});

async function flushMicrotasks(times = 20): Promise<void> {
  if (times > 0) {
    await Promise.resolve();
    await flushMicrotasks(times - 1);
  }
}

async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  const { done } = await reader.read();

  if (!done) {
    await readAll(reader);
  }
}

async function outcomeOf(output: Promise<string>, problem: Error): Promise<string> {
  try {
    await output;

    return "ended";
  } catch (error) {
    return error === problem ? "failed" : "failed with another error";
  }
}

const chunkLists = fc.array(
  fc.oneof(fc.string(), fc.constantFrom("<p>", "</p>", "<head>", "</head>", '<a title="x>')),
  { minLength: 1, maxLength: 6 }
);

describe("injectQueryData, wherever the response ends", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves no timer and throws nothing once the response is cancelled", async () => {
    await fc.assert(
      fc.asyncProperty(
        chunkLists,
        fc.nat(),
        fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
        async (chunks, cancelAt, macrotaskAfter) => {
          vi.useFakeTimers();
          const client = createTestClient();
          const { readable, writable } = injectQueryData(client);
          const reader = readable.getReader();
          const writer = writable.getWriter();
          const read = readAll(reader).catch(() => {});
          const written = chunks.slice(0, cancelAt % (chunks.length + 1));

          await inOrder(written.entries(), async ([index, chunk]) => {
            client.set(numberQueries.detail(index), index);
            void writer.write(encoder.encode(chunk)).catch(() => {});
            await flushMicrotasks();

            if (macrotaskAfter[index] === true) {
              vi.advanceTimersByTime(0);
              await flushMicrotasks();
            }
          });

          await reader.cancel();
          await read;
          expect(vi.getTimerCount()).toBe(0);
          expect(() => {
            vi.advanceTimersByTime(1000);
          }).not.toThrow();
          vi.useRealTimers();
        }
      )
    );
  });

  it("fails the response with what serialize threw, in the shell or any later flush, and lets nothing escape", async () => {
    await fc.assert(
      fc.asyncProperty(chunkLists, fc.nat({ max: 5 }), async (chunks, failingCall) => {
        vi.useFakeTimers();
        const client = createTestClient();
        const problem = new Error("cannot serialize");
        let calls = 0;

        const { readable, writable } = injectQueryData(client, {
          serialize: (value) => {
            calls += 1;

            if (calls === failingCall + 1) {
              throw problem;
            }

            return JSON.stringify(value);
          },
        });

        const outcome = outcomeOf(new Response(readable).text(), problem);
        const writer = writable.getWriter();

        await inOrder(chunks.entries(), async ([index, chunk]) => {
          client.set(numberQueries.detail(index), index);
          void writer.write(encoder.encode(chunk)).catch(() => {});
          await flushMicrotasks();
          expect(() => {
            vi.advanceTimersByTime(0);
          }).not.toThrow();
          await flushMicrotasks();
        });

        await writer.close().catch(() => {});
        await expect(outcome).resolves.toBe(calls > failingCall ? "failed" : "ended");
        vi.useRealTimers();
      })
    );
  });
});

const INJECTED = new RegExp(
  String.raw`<script>\(self\.${INBOX}\|\|=\[\]\)\.push\((?<batch>.*?)\);document\.currentScript\.remove\(\)<\/script>`,
  "gsu"
);

const batchSchema = v.array(v.object({ key: v.string() }));

function sentKeys(html: string): string[] {
  return [...html.matchAll(INJECTED)].flatMap(({ groups }) => {
    return v.parse(batchSchema, runInThisContext(`(${groups?.["batch"] ?? ""})`)).map(({ key }) => {
      return key;
    });
  });
}

function chunksOf(bytes: Uint8Array, cuts: readonly number[]): Uint8Array[] {
  const ends = [
    ...new Set([
      ...cuts.map((cut) => {
        return cut % (bytes.length + 1);
      }),
      bytes.length,
    ]),
  ].toSorted((a, b) => {
    return a - b;
  });

  return ends.flatMap((end, index) => {
    const chunk = bytes.subarray(ends[index - 1] ?? 0, end);

    return chunk.length > 0 ? [chunk] : [];
  });
}

const pages = fc.oneof(
  reactDocument.map((page) => {
    return { page, prefix: "", suffix: "" };
  }),
  reactBody.map((page) => {
    return { page, prefix: ROOT_PREFIX, suffix: ROOT_SUFFIX };
  })
);

describe("injectQueryData, for any page that React writes, cut anywhere and read at any pace", () => {
  it("keeps the HTML byte for byte, changes nothing the browser builds, runs every script, and sends each entry once", async () => {
    await fc.assert(
      fc.asyncProperty(
        pages,
        fc.array(fc.nat(), { maxLength: 8 }),
        fc.array(fc.boolean(), { minLength: 9, maxLength: 9 }),
        fc.array(fc.nat({ max: 2 }), { minLength: 9, maxLength: 9 }),
        async ({ page, prefix, suffix }, cuts, pauses, arrivals) => {
          const client = createTestClient();
          const { readable, writable } = injectQueryData(client);
          const output = new Response(readable).text();
          const writer = writable.getWriter();
          let arrived = 0;

          await inOrder(chunksOf(encoder.encode(page), cuts).entries(), async ([index, chunk]) => {
            for (const id of Array.from({ length: arrivals[index] ?? 0 }, (_, offset) => {
              return arrived + offset;
            })) {
              client.set(numberQueries.detail(id), id);
            }

            arrived += arrivals[index] ?? 0;
            void writer.write(chunk);
            await (pauses[index] === true ? sleep(1) : Promise.resolve());
          });

          await writer.close();
          const html = await output;
          const before = parseHtml(`${prefix}${page}${suffix}`);
          const after = parseHtml(`${prefix}${html}${suffix}`);
          const keys = sentKeys(html);

          expect(html.replaceAll(INJECTED, "")).toBe(page);
          expect({ mode: after.mode, tree: after.tree }).toStrictEqual({
            mode: before.mode,
            tree: before.tree,
          });
          expect(
            after.injected.filter((verdict) => {
              return verdict !== "run";
            })
          ).toStrictEqual([]);
          expect(new Set(keys).size).toBe(keys.length);
        }
      ),
      { numRuns: 150 }
    );
  }, 60_000);
});
