import { setTimeout as sleep } from "node:timers/promises";
import { runInThisContext } from "node:vm";

import { Window } from "happy-dom";
import { Suspense } from "react";
import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";
import * as v from "valibot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { INBOX } from "../../src/core/transfer.ts";
import {
  defineQueries,
  injectQueryData,
  QueryProvider,
  receiveQueryData,
  useQuery,
} from "../../src/index.ts";
import type { InjectQueryDataOptions, QueryClient } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

interface Todo {
  id: number;
  title: string;
  done: boolean;
}

function todo(id: number, title = "Do Laundry"): Todo {
  return { id, title, done: false };
}

const todoQueries = defineQueries("todos", {
  detail: async (id: number) => {
    await sleep(id * 10);

    return todo(id);
  },
});

const encoder = new TextEncoder();

const INJECTED = new RegExp(
  String.raw`<script(?: nonce="[^"]*")?>\(self\.${INBOX}\|\|=\[\]\)\.push\((?<batch>.*?)\);document\.currentScript\.remove\(\)<\/script>`,
  "gsu"
);

const batchSchema = v.array(v.object({ key: v.string() }));

function sentKeys(html: string): string[][] {
  return [...html.matchAll(INJECTED)].map(({ groups }) => {
    return v.parse(batchSchema, runInThisContext(`(${groups?.["batch"] ?? ""})`)).map(({ key }) => {
      return key;
    });
  });
}

async function writeFlushes(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  flushes: readonly (readonly string[])[],
  beforeFlush: (index: number) => void | Promise<void>,
  index = 0
): Promise<void> {
  const chunks = flushes[index];

  if (chunks === undefined) {
    return;
  }

  await beforeFlush(index);

  for (const chunk of chunks) {
    void writer.write(encoder.encode(chunk));
  }

  await sleep(10);
  await writeFlushes(writer, flushes, beforeFlush, index + 1);
}

async function injectFlushes(
  client: QueryClient,
  flushes: readonly (readonly string[])[],
  {
    beforeFlush = () => {},
    options = {},
  }: {
    readonly beforeFlush?: (index: number) => void | Promise<void>;
    readonly options?: InjectQueryDataOptions;
  } = {}
): Promise<string> {
  const { readable, writable } = injectQueryData(client, options);
  const output = new Response(readable).text();
  const writer = writable.getWriter();
  await writeFlushes(writer, flushes, beforeFlush);
  await writer.close();

  return await output;
}

function Title({ id }: { readonly id: number }) {
  const { data } = useQuery(todoQueries.detail(id));

  return <h1>{data.title}</h1>;
}

async function renderPage(client: QueryClient, page: ReactNode): Promise<string> {
  const stream = await renderToReadableStream(
    <QueryProvider client={client}>{page}</QueryProvider>
  );

  return await new Response(stream.pipeThrough(injectQueryData(client))).text();
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  return new Uint8Array(
    chunks.flatMap((chunk) => {
      return [...chunk];
    })
  );
}

describe("where injectQueryData puts the data", () => {
  beforeEach(() => {
    vi.stubGlobal("window", undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("puts the data of a document's shell just before </head>", async () => {
    const html = await renderPage(
      createTestClient(),
      <html lang="en">
        <head>
          <title>Todos</title>
        </head>
        <body>
          <Title id={1} />
        </body>
      </html>
    );

    const head = html.slice(0, html.indexOf("</head>"));

    expect(sentKeys(head)).toStrictEqual([['["todos","detail",1]']]);
    expect(head).toMatch(/<\/title><script>[^<]*<\/script>$/u);
  });

  it("puts the data of a shell rendered into an element at the front of the stream", async () => {
    const html = await renderPage(createTestClient(), <Title id={1} />);

    expect(sentKeys(html)).toStrictEqual([['["todos","detail",1]']]);
    expect(html).toMatch(/^<script>[^<]*<\/script><h1>Do Laundry<\/h1>$/u);
  });

  it("puts the data of a Suspense boundary in front of the flush that shows it", async () => {
    const html = await renderPage(
      createTestClient(),
      <main>
        <Title id={1} />
        <Suspense fallback={<p>Loading...</p>}>
          <Title id={3} />
        </Suspense>
      </main>
    );

    const boundary = html.indexOf('<div hidden id="S:0">');

    expect(sentKeys(html)).toStrictEqual([['["todos","detail",1]'], ['["todos","detail",3]']]);
    expect(sentKeys(html.slice(html.indexOf("</main>"), boundary))).toStrictEqual([
      ['["todos","detail",3]'],
    ]);
    expect(html.slice(0, boundary)).toMatch(/<\/script>$/u);
  });
});

describe("what injectQueryData sends", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends each entry once, again only when it changes, and never a failed one", async () => {
    vi.stubGlobal("window", undefined);

    const queries = defineQueries("todos", {
      detail: (id: number) => {
        if (id === 3) {
          throw new Error("password=hunter2");
        }

        return todo(id);
      },
    });

    const client = createTestClient();

    const html = await injectFlushes(
      client,
      [["<p>shell</p>"], ["<p>a</p>"], ["<p>b</p>"], ["<p>c</p>"]],
      {
        beforeFlush: async (index) => {
          if (index === 0) {
            await client.query(queries.detail(1));
          } else if (index === 1) {
            await client.query(queries.detail(2));
            await client.query(queries.detail(3)).catch(() => {});
          } else if (index === 2) {
            await sleep(1);
            client.set(queries.detail(1), todo(1, "Walk the Dog"));
          }
        },
      }
    );

    expect(sentKeys(html)).toStrictEqual([
      ['["todos","detail",1]'],
      ['["todos","detail",2]'],
      ['["todos","detail",1]'],
    ]);
    expect(html).not.toContain("hunter2");
  });

  it("sends a string with </script> without closing the script early", async () => {
    const client = createTestClient();
    const title = `</script><script>alert(1)</script>${String.fromCodePoint(0x20_28)}`;
    client.set(todoQueries.detail(1), todo(1, title));

    const html = await injectFlushes(client, [["<p>shell</p>"]]);
    const [match] = html.matchAll(INJECTED);
    const batch: unknown = runInThisContext(`(${match?.groups?.["batch"] ?? ""})`);

    expect(html.match(/<\/script>/gu)).toHaveLength(1);
    expect(batch).toMatchObject([{ data: todo(1, title) }]);
  });

  it("uses what serialize returns as is, and puts the nonce on the script", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1000 });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));

    const serialize = vi.fn<NonNullable<InjectQueryDataOptions["serialize"]>>(() => {
      return "devalue.uneval(batch)";
    });

    const html = await injectFlushes(client, [["<p>shell</p>"]], {
      options: { serialize, nonce: "r4nd0m" },
    });

    expect(html).toBe(
      `<script nonce="r4nd0m">(self.${INBOX}||=[]).push(devalue.uneval(batch));document.currentScript.remove()</script><p>shell</p>`
    );
    expect(serialize).toHaveBeenCalledExactlyOnceWith([
      { key: '["todos","detail",1]', data: todo(1), at: 1000 },
    ]);
  });

  it("puts a nonce with & and quotes on the script as it is", async () => {
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    const nonce = 'a&quot;"b';

    const html = await injectFlushes(client, [["<p>shell</p>"]], { options: { nonce } });
    const { document } = new Window();
    document.body.innerHTML = html;

    expect(document.querySelector("script")?.getAttribute("nonce")).toBe(nonce);
  });

  it("fails the response, not the process, when the shell's data cannot be serialized", async () => {
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));

    const { readable, writable } = injectQueryData(client, {
      serialize: () => {
        throw new Error("cannot serialize");
      },
    });

    await Promise.all([
      expect(new Response(readable).text()).rejects.toThrow("cannot serialize"),
      writable.getWriter().write(encoder.encode("<p>shell</p>")),
    ]);
  });

  it("writes no empty chunk when the data goes at the edge of one", async () => {
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));

    const { readable, writable } = injectQueryData(client);
    const chunks: Uint8Array[] = [];

    const reading = readable.pipeTo(
      new WritableStream({
        write: (chunk) => {
          chunks.push(chunk);
        },
      })
    );

    const writer = writable.getWriter();
    await writer.write(encoder.encode("<p>shell</p>"));
    await sleep(10);
    client.set(todoQueries.detail(2), todo(2));
    await writer.write(encoder.encode("<p>next</p>"));
    await writer.close();
    await reading;

    expect(sentKeys(new TextDecoder().decode(concatChunks(chunks)))).toStrictEqual([
      ['["todos","detail",1]'],
      ['["todos","detail",2]'],
    ]);
    expect(
      chunks.filter((chunk) => {
        return chunk.length === 0;
      })
    ).toStrictEqual([]);
  });
});

function markData(html: string): string {
  return html.replaceAll(INJECTED, "<data>");
}

describe("where injectQueryData sees a flush", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends a shell written in several chunks once, with its data in front", async () => {
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));

    const html = await injectFlushes(client, [["<p>sh", "ell</p>"]]);

    expect(markData(html)).toBe("<data><p>shell</p>");
  });

  it("puts data that comes during a flush in front of the next flush", async () => {
    const client = createTestClient();
    const { readable, writable } = injectQueryData(client);
    const output = new Response(readable).text();
    const writer = writable.getWriter();
    await writer.write(encoder.encode("<p>shell</p>"));
    await sleep(10);
    await writer.write(encoder.encode("<p>a</p><script>"));
    client.set(todoQueries.detail(1), todo(1));
    await writer.write(encoder.encode("x()</script><p>b</p>"));
    await sleep(10);
    await writer.write(encoder.encode("<p>c</p>"));
    await writer.close();
    const html = await output;

    expect(markData(html)).toBe("<p>shell</p><p>a</p><script>x()</script><p>b</p><data><p>c</p>");
    expect(sentKeys(html)).toStrictEqual([['["todos","detail",1]']]);
  });

  it("puts data at the first safe point after a flush that starts inside a tag", async () => {
    const client = createTestClient();

    const html = await injectFlushes(client, [['<p title="x'], ['" class="y'], ['">b</p>']], {
      beforeFlush: (index) => {
        if (index === 1) {
          client.set(todoQueries.detail(1), todo(1));
        }
      },
    });

    expect(markData(html)).toBe('<p title="x" class="y"><data>b</p>');
  });

  it("leaves no timer once the response ends or is cancelled", async () => {
    vi.useFakeTimers();
    const client = createTestClient();

    const ended = injectQueryData(client);
    const endedReader = ended.readable.getReader();
    const read = endedReader.read();
    const endedWriter = ended.writable.getWriter();
    await endedWriter.write(encoder.encode("<p>shell</p>"));
    await endedWriter.close();
    await read;

    const cancelled = injectQueryData(client);
    const cancelledReader = cancelled.readable.getReader();
    void cancelledReader.read();
    await cancelled.writable.getWriter().write(encoder.encode("<p>shell</p>"));
    await cancelledReader.cancel();

    expect(vi.getTimerCount()).toBe(0);
  });
});

const lineQueries = defineQueries("lines", {
  list: async (count: number) => {
    await sleep(20);

    return Array.from({ length: count }, (_, index) => {
      return `line ${index} é😀 <b> & "q"`;
    });
  },
});

const extraQueries = defineQueries("extras", {
  detail: (id: number) => {
    return id;
  },
});

function Lines({ count }: { readonly count: number }) {
  const { data } = useQuery(lineQueries.list(count));

  return (
    <section>
      {data.map((line) => {
        return (
          <div key={line} title={`${line} > x`}>
            <svg viewBox="0 0 10 10">
              <title>{line}</title>
              <path d="M0 0L10 10" />
            </svg>
            <template>
              <p>{line}</p>
            </template>
            <textarea defaultValue={line} />
            <style>{`p > a { content: "${line}" }`}</style>
            <span>{line}</span>
          </div>
        );
      })}
    </section>
  );
}

function countMatches(html: string, pattern: RegExp): number {
  return html.match(pattern)?.length ?? 0;
}

// React escapes `<` and `>` in text and attribute values, so only tags, comments, and raw text
// hold them.
function isSafePoint(html: string): boolean {
  const lastTag = html.slice(html.lastIndexOf("<"));

  const open = ["script", "style", "title", "textarea", "template", "svg"].filter((name) => {
    return (
      countMatches(html, new RegExp(`<${name}[\\s/>]`, "gu")) >
      countMatches(html, new RegExp(`</${name}>`, "gu"))
    );
  });

  return (
    html.endsWith(">") &&
    lastTag.split('"').length % 2 === 1 &&
    open.length === 0 &&
    countMatches(html, /<!--/gu) === countMatches(html, /-->/gu)
  );
}

async function readSlowly(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  client: QueryClient,
  chunks: Uint8Array[] = []
): Promise<Uint8Array[]> {
  client.set(extraQueries.detail(chunks.length), chunks.length);
  await sleep(1);
  const { done, value } = await reader.read();

  if (done) {
    return chunks;
  }

  chunks.push(value);

  return await readSlowly(reader, client, chunks);
}

describe("injectQueryData with a reader slower than React", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("never puts data inside a tag, a script, a template, or an svg that a chunk splits", async () => {
    vi.stubGlobal("window", undefined);
    const client = createTestClient();

    const stream = await renderToReadableStream(
      <QueryProvider client={client}>
        <html lang="en">
          <head>
            <title>Lines</title>
          </head>
          <body>
            <Suspense fallback={<p>Loading...</p>}>
              <Lines count={300} />
            </Suspense>
          </body>
        </html>
      </QueryProvider>
    );

    const fromReact: Uint8Array[] = [];

    const recorder = new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        fromReact.push(chunk);
        controller.enqueue(chunk);
      },
    });

    const output = await readSlowly(
      stream.pipeThrough(recorder).pipeThrough(injectQueryData(client)).getReader(),
      client
    );

    // latin1 keeps one character per byte, so string indexes are byte offsets.
    const html = Buffer.concat(fromReact).toString("latin1");
    const injected = Buffer.concat(output).toString("latin1");
    let removed = 0;

    const points = [...injected.matchAll(INJECTED)].map((match) => {
      const point = match.index - removed;
      removed += match[0].length;

      return point;
    });

    const chunkEnds = fromReact.map((_, index) => {
      return Buffer.concat(fromReact.slice(0, index + 1)).length;
    });

    expect(injected.replaceAll(INJECTED, "")).toBe(html);
    expect(
      points.filter((point) => {
        return !isSafePoint(html.slice(0, point));
      })
    ).toStrictEqual([]);
    expect(
      chunkEnds.filter((end) => {
        return !isSafePoint(html.slice(0, end));
      }).length
    ).toBeGreaterThan(0);
    expect(
      points.filter((point) => {
        return !chunkEnds.includes(point);
      }).length
    ).toBeGreaterThan(0);
    expect(injected.indexOf('"[\\"lines\\",\\"list\\",300]"')).toBeLessThan(
      injected.indexOf('<div hidden id="S:0">')
    );
  });
});

function runScript(script: string) {
  const remove = vi.fn<() => void>();
  vi.stubGlobal("self", globalThis);
  vi.stubGlobal("document", { currentScript: { remove } });
  runInThisContext(script.replaceAll(/^<script[^>]*>|<\/script>$/gu, ""));

  return remove;
}

describe(receiveQueryData, () => {
  beforeEach(() => {
    vi.stubGlobal(INBOX, undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("puts in the cache the data that came before it and the data that comes after it", async () => {
    vi.stubGlobal("window", undefined);
    const server = createTestClient();

    const html = await injectFlushes(server, [["<p>shell</p>"], ["<p>later</p>"]], {
      beforeFlush: async (index) => {
        await server.query(todoQueries.detail(index + 1));
      },
    });

    const [shell = "", later = ""] = [...html.matchAll(INJECTED)].map(([script]) => {
      return script;
    });

    vi.stubGlobal("window", {});
    const browser = createTestClient({ queries: { staleTime: 60 * 1000 } });

    expect(runScript(shell)).toHaveBeenCalledOnce();
    receiveQueryData(browser);
    expect(runScript(later)).toHaveBeenCalledOnce();
    expect(browser.get(todoQueries.detail(1))).toStrictEqual(todo(1));
    expect(browser.get(todoQueries.detail(2))).toStrictEqual(todo(2));
  });

  it("puts in the cache the data that comes after it when none came before", async () => {
    vi.stubGlobal("window", undefined);
    const server = createTestClient();

    const html = await injectFlushes(server, [["<p>shell</p>"]], {
      beforeFlush: async () => {
        await server.query(todoQueries.detail(1));
      },
    });

    vi.stubGlobal("window", {});
    const browser = createTestClient({ queries: { staleTime: 60 * 1000 } });
    receiveQueryData(browser);
    runScript(html.replace("<p>shell</p>", ""));

    expect(browser.get(todoQueries.detail(1))).toStrictEqual(todo(1));
  });

  it("drops data that nothing reads once the client-wide gcTime has passed since it came", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});

    const queries = defineQueries("todos", {
      detail: {
        fn: (id: number) => {
          return todo(id);
        },
        gcTime: 60 * 60 * 1000,
      },
    });

    const batch = [1, 2].map((id) => {
      return { key: `["todos","detail",${id}]`, data: todo(id), at: Date.now() };
    });

    vi.stubGlobal(INBOX, [batch]);
    const browser = createTestClient({ queries: { gcTime: 10 * 60 * 1000 } });
    receiveQueryData(browser);

    vi.advanceTimersByTime(10 * 60 * 1000 - 1);
    expect(browser.get(queries.detail(1))).toStrictEqual(todo(1));
    vi.advanceTimersByTime(1);
    expect(browser.get(queries.detail(2))).toBeUndefined();

    vi.advanceTimersByTime(60 * 60 * 1000 - 2);
    expect(browser.get(queries.detail(1))).toStrictEqual(todo(1));
    vi.advanceTimersByTime(1);
    expect(browser.get(queries.detail(1))).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the timer of received data through invalidate() and stops it on clear()", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    vi.stubGlobal(INBOX, [[{ key: '["todos","detail",1]', data: todo(1), at: Date.now() }]]);

    const browser = createTestClient();
    receiveQueryData(browser);
    await browser.invalidate();

    expect(vi.getTimerCount()).toBe(1);
    browser.clear();
    expect(vi.getTimerCount()).toBe(0);
  });
});
