import { setTimeout as sleep } from "node:timers/promises";
import { runInThisContext } from "node:vm";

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
    const late = Promise.withResolvers<Todo>();

    const lateQueries = defineQueries("late", {
      todo: async () => {
        return await late.promise;
      },
    });

    function LateTitle() {
      return <h1>{useQuery(lateQueries.todo()).data.title}</h1>;
    }

    const client = createTestClient();

    const stream = await renderToReadableStream(
      <QueryProvider client={client}>
        <main>
          <Title id={1} />
          <Suspense fallback={<p>Loading...</p>}>
            <LateTitle />
          </Suspense>
        </main>
      </QueryProvider>
    );

    const decoder = new TextDecoder();
    let html = "";

    for await (const chunk of stream.pipeThrough(injectQueryData(client))) {
      html += decoder.decode(chunk, { stream: true });

      if (html.includes("</main>")) {
        late.resolve(todo(3));
      }
    }

    const boundary = html.indexOf('<div hidden id="S:0">');

    expect(sentKeys(html)).toStrictEqual([['["todos","detail",1]'], ['["late","todo"]']]);
    expect(sentKeys(html.slice(html.indexOf("</main>"), boundary))).toStrictEqual([
      ['["late","todo"]'],
    ]);
    expect(html.slice(0, boundary)).toMatch(/<\/script>$/u);
  });
});

describe("injectQueryData options and timers", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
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

describe(receiveQueryData, () => {
  beforeEach(() => {
    vi.stubGlobal(INBOX, undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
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
