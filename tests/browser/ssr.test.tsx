import { delay, http, HttpResponse } from "msw";
import { setupWorker } from "msw/browser";
import { Suspense } from "react";
import { hydrateRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { renderToReadableStream } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { TodoPage } from "../../examples/todos/todo-page.tsx";
import { dehydrate, hydrate } from "../../src/core/hydration.ts";
import type { DehydratedEntry } from "../../src/core/hydration.ts";
import { QueryProvider } from "../../src/index.ts";
import type { QueryClient } from "../../src/index.ts";

vi.mock(import("../../examples/todos/api.ts"), async (importOriginal) => {
  const mod = await importOriginal();

  return { ...mod, api: mod.api.extend({ retry: 0 }) };
});

const SLOW_TODO = 10;

const requests: string[] = [];

const worker = setupWorker(
  http.get("*/api/todos/:id", async ({ request, params }) => {
    const id = Number(params["id"]);
    requests.push(new URL(request.url).pathname);
    await delay(id === SLOW_TODO ? 300 : 30);

    return HttpResponse.json({ id, title: `Todo ${id}`, done: false });
  })
);

interface Chunk {
  readonly sent: DehydratedEntry[];
  readonly html: string;
}

const cleanups: (() => void)[] = [];

function App({ client, todoIds }: { readonly client: QueryClient; readonly todoIds: number[] }) {
  return (
    <QueryProvider client={client}>
      <main>
        {todoIds.map((todoId) => {
          return (
            <Suspense key={todoId} fallback={<p>Loading...</p>}>
              <TodoPage todoId={todoId} />
            </Suspense>
          );
        })}
      </main>
    </QueryProvider>
  );
}

async function serverChunks(todoIds: number[]): Promise<Chunk[]> {
  const server = makeQueryClient();
  const stream = await renderToReadableStream(<App client={server} todoIds={todoIds} />);
  const sentKeys = new Set<string>();
  const chunks: Chunk[] = [];

  for await (const html of stream.pipeThrough(new TextDecoderStream())) {
    const sent = dehydrate(server).filter(({ key }) => {
      return !sentKeys.has(key);
    });

    for (const { key } of sent) {
      sentKeys.add(key);
    }

    chunks.push({ sent: structuredClone(sent), html });
  }

  return chunks;
}

function blankDocument(): Document {
  const frame = document.createElement("iframe");
  document.body.append(frame);

  cleanups.push(() => {
    frame.remove();
  });

  if (frame.contentDocument === null) {
    throw new Error("the iframe has no document");
  }

  return frame.contentDocument;
}

function streamingDocument(): Document {
  const doc = blankDocument();
  doc.open();

  cleanups.unshift(() => {
    doc.close();
  });

  return doc;
}

function write(doc: Document, html: string) {
  // oxlint-disable-next-line typescript/no-deprecated -- only an open document stays loading, and React waits for streamed Suspense boundaries only while it loads
  doc.write(html);
}

async function streamInto(
  doc: Document,
  browser: QueryClient,
  [chunk, ...rest]: readonly Chunk[],
  dataLateBy: number
): Promise<void> {
  if (chunk === undefined) {
    return;
  }

  if (dataLateBy === 0) {
    hydrate(browser, chunk.sent);
  }

  write(doc, chunk.html);

  if (dataLateBy > 0) {
    await delay(dataLateBy);
    hydrate(browser, chunk.sent);
  }

  await delay(100);
  await streamInto(doc, browser, rest, dataLateBy);
}

function hydrateIn(container: HTMLElement, client: QueryClient, todoIds: number[]) {
  const errors: unknown[] = [];

  const root: Root = hydrateRoot(container, <App client={client} todoIds={todoIds} />, {
    onRecoverableError: (error) => {
      errors.push(error);
    },
  });

  cleanups.push(() => {
    root.unmount();
  });

  return errors;
}

function headings(parent: ParentNode): string[] {
  return [...parent.querySelectorAll("h1")].map((heading) => {
    return heading.textContent;
  });
}

describe("TodoPage rendered on a server and hydrated in Chromium", () => {
  beforeAll(async () => {
    await worker.start({
      quiet: true,
      onUnhandledFrame: "bypass",
      serviceWorker: { url: "/mockServiceWorker.generated.js" },
    });
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }

    requests.length = 0;
  });

  afterAll(async () => {
    await worker.stop();
  });

  it("keeps the server HTML, with no fallback and no request, while the data is fresh", async () => {
    const server = makeQueryClient();
    const stream = await renderToReadableStream(<App client={server} todoIds={[1]} />);
    await stream.allReady;
    const html = await new Response(stream).text();
    const sent = structuredClone(dehydrate(server));
    expect(requests).toStrictEqual(["/api/todos/1"]);
    requests.length = 0;

    const container = blankDocument().body;
    container.innerHTML = html;
    const changes: string[] = [];

    const observer = new MutationObserver(() => {
      changes.push(container.textContent);
    });

    observer.observe(container, { childList: true, subtree: true, characterData: true });
    await delay(1500);

    const browser = makeQueryClient();
    hydrate(browser, sent);
    const errors = hydrateIn(container, browser, [1]);
    await delay(1500);
    observer.disconnect();

    expect(headings(container)).toStrictEqual(["Todo 1"]);
    expect(changes).toStrictEqual([]);
    expect(errors).toStrictEqual([]);
    expect(requests).toStrictEqual([]);
  });

  it.each([
    { order: "each chunk after the data it needs", dataLateBy: 0, browserRequests: [] },
    {
      order: "the data half a second after its chunk",
      dataLateBy: 500,
      browserRequests: ["/api/todos/1", "/api/todos/10"],
    },
  ])("streams $order", async ({ dataLateBy, browserRequests }) => {
    const [shell, ...rest] = await serverChunks([1, SLOW_TODO]);

    expect(
      [shell, ...rest].map((chunk) => {
        return chunk?.sent.map(({ key }) => {
          return key;
        });
      })
    ).toStrictEqual([[], ['["todos","detail",1]'], ['["todos","detail",10]']]);

    requests.length = 0;
    const doc = streamingDocument();
    write(doc, `<div id="root">${shell?.html ?? ""}</div>`);
    const browser = makeQueryClient();
    const errors = hydrateIn(doc.querySelector("#root") ?? doc.body, browser, [1, SLOW_TODO]);
    await streamInto(doc, browser, rest, dataLateBy);
    await delay(500);

    expect(headings(doc)).toStrictEqual(["Todo 1", "Todo 10"]);
    expect(errors).toStrictEqual([]);
    expect(requests).toStrictEqual(browserRequests);
  });
});
