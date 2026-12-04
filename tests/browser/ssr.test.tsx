import { delay, http, HttpResponse } from "msw";
import { setupWorker } from "msw/browser";
import { hydrateRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { renderToReadableStream } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { App } from "../../examples/todos/app.tsx";
import { TodoPage } from "../../examples/todos/todo-page.tsx";
import { injectQueryData, QueryProvider, receiveQueryData } from "../../src/index.ts";

vi.mock(import("../../examples/todos/api.ts"), async (importOriginal) => {
  const mod = await importOriginal();

  return { ...mod, api: mod.api.extend({ retry: 0 }) };
});

const NONCE = "r4nd0m";

const requests: string[] = [];

const LIST_ARRIVES_AFTER_SHELL_MS = 300;

const WATCH_FOR_CHANGES_MS = 1500;

const worker = setupWorker(
  http.get("*/api/todos", async ({ request }) => {
    const url = new URL(request.url);
    requests.push(`GET ${url.pathname}${url.search}`);
    await delay(LIST_ARRIVES_AFTER_SHELL_MS);

    return HttpResponse.json([{ id: 1, title: "Do Laundry", done: false }]);
  }),
  http.get("*/api/todos/:id", async ({ params }) => {
    const id = Number(params["id"]);
    requests.push(`GET /api/todos/${id}`);
    await delay(30);

    return HttpResponse.json({ id, title: `Todo ${id}`, done: false });
  }),
  http.put("*/api/todos/:id", async ({ request }) => {
    requests.push(`PUT ${new URL(request.url).pathname}`);

    return HttpResponse.json(await request.json());
  })
);

const cleanups: (() => void)[] = [];

interface Page {
  readonly doc: Document;
  readonly window: Window;
  readonly violations: string[];
}

type Inbox = (readonly unknown[])[] | { readonly push: (batch: readonly unknown[]) => void };

function openPage(): Page {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const doc = frame.contentDocument;
  const frameWindow = frame.contentWindow;

  if (doc === null || frameWindow === null) {
    throw new Error("the iframe has no document");
  }

  doc.open();
  const violations: string[] = [];

  doc.addEventListener("securitypolicyviolation", (event) => {
    violations.push(event.violatedDirective);
  });

  // SAFETY: the test only passes the value through, whatever the scripts store.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the global object is outside the type system
  const shared = globalThis as { __nkfr26_query?: Inbox | undefined };

  Object.defineProperty(frameWindow, "__nkfr26_query", {
    get: () => {
      return shared.__nkfr26_query;
    },
    set: (value: Inbox | undefined) => {
      shared.__nkfr26_query = value;
    },
  });

  cleanups.push(() => {
    doc.close();
    frame.remove();
    shared.__nkfr26_query = undefined;
  });

  return { doc, window: frameWindow, violations };
}

function write(doc: Document, html: string) {
  // oxlint-disable-next-line typescript/no-deprecated -- only an open document stays loading, and React waits for streamed Suspense boundaries only while it loads
  doc.write(html);
}

async function writeStream(doc: Document, body: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();

  for await (const chunk of body) {
    write(doc, decoder.decode(chunk, { stream: true }));
  }
}

function keepRoot(root: Root) {
  cleanups.push(() => {
    root.unmount();
  });
}

function shownText(doc: Document): string {
  return [...doc.querySelectorAll("p, li")]
    .flatMap((element) => {
      return element.checkVisibility() ? [element.textContent] : [];
    })
    .join("|");
}

function injectedScripts(doc: Document): Element[] {
  return [...doc.querySelectorAll("script")].filter((script) => {
    return script.textContent.includes("__nkfr26_query");
  });
}

describe("a page rendered as in server.tsx and hydrated as in main.tsx, in Chromium", () => {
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

  it.each([
    { page: "with the data", inject: true, csp: false, refetched: false },
    { page: "with the data, under a nonce CSP", inject: true, csp: true, refetched: false },
    { page: "without the data", inject: false, csp: false, refetched: true },
    {
      page: "with the data but no nonce, under a CSP",
      inject: "no nonce",
      csp: true,
      refetched: true,
    },
  ] as const)("streams the page $page", async ({ inject, csp, refetched }) => {
    const { doc, window: pageWindow, violations } = openPage();
    const errors: unknown[] = [];
    const texts: string[] = [];

    const observer = new MutationObserver(() => {
      texts.push(shownText(doc));
    });

    Object.defineProperty(pageWindow, "main", {
      value: () => {
        const client = makeQueryClient();
        receiveQueryData(client);

        keepRoot(
          hydrateRoot(
            doc,
            <QueryProvider client={client}>
              <App />
            </QueryProvider>,
            {
              onRecoverableError: (error) => {
                errors.push(error);
              },
            }
          )
        );

        observer.observe(doc.body, { childList: true, subtree: true, characterData: true });
      },
    });

    if (csp) {
      write(
        doc,
        `<meta http-equiv="Content-Security-Policy" content="script-src 'nonce-${NONCE}'">`
      );
    }

    const server = makeQueryClient();

    const stream = await renderToReadableStream(
      <QueryProvider client={server}>
        <App />
      </QueryProvider>,
      { bootstrapScriptContent: "main()", nonce: NONCE }
    );

    await writeStream(
      doc,
      inject === false
        ? stream
        : stream.pipeThrough(injectQueryData(server, inject === true ? { nonce: NONCE } : {}))
    );

    await expect
      .poll(() => {
        return shownText(doc);
      })
      .toBe("Do LaundryMark as done");
    await delay(500);
    const requestsBeforeClick = [...requests];
    doc.querySelector("li button")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    await expect
      .poll(() => {
        return doc.querySelector("li button")?.textContent;
      })
      .toBe("Mark as open");
    observer.disconnect();
    await expect
      .poll(() => {
        return requests.slice(requestsBeforeClick.length);
      })
      .toStrictEqual(["PUT /api/todos/1", "GET /api/todos?filters=all"]);

    const blocked = inject === "no nonce";

    expect({
      requests: requestsBeforeClick,
      errors,
      fallbackShown: texts.includes("Loading..."),
      fallbackAfterList: texts
        .slice(texts.indexOf("Do LaundryMark as done"))
        .includes("Loading..."),
      scriptsLeft: injectedScripts(doc).length > 0,
      violated: violations.length > 0,
    }).toStrictEqual({
      requests: refetched
        ? ["GET /api/todos?filters=all", "GET /api/todos?filters=all"]
        : ["GET /api/todos?filters=all"],
      errors: [],
      fallbackShown: true,
      fallbackAfterList: false,
      scriptsLeft: blocked,
      violated: blocked,
    });
  });

  it("keeps the HTML of a page rendered into an element, with no request, while the data is fresh", async () => {
    const { doc } = openPage();
    const server = makeQueryClient();

    const stream = await renderToReadableStream(
      <QueryProvider client={server}>
        <TodoPage todoId={1} />
      </QueryProvider>
    );

    await stream.allReady;
    write(doc, '<div id="root">');
    await writeStream(doc, stream.pipeThrough(injectQueryData(server)));
    write(doc, "</div>");
    expect(requests).toStrictEqual(["GET /api/todos/1"]);
    requests.length = 0;

    const container = doc.querySelector("#root") ?? doc.body;
    const changes: string[] = [];

    const observer = new MutationObserver(() => {
      changes.push(container.textContent);
    });

    observer.observe(container, { childList: true, subtree: true, characterData: true });
    await delay(WATCH_FOR_CHANGES_MS);

    const browser = makeQueryClient();
    receiveQueryData(browser);
    const errors: unknown[] = [];

    keepRoot(
      hydrateRoot(
        container,
        <QueryProvider client={browser}>
          <TodoPage todoId={1} />
        </QueryProvider>,
        {
          onRecoverableError: (error) => {
            errors.push(error);
          },
        }
      )
    );

    await delay(WATCH_FOR_CHANGES_MS);
    observer.disconnect();

    expect(container.innerHTML).toBe("<article><h1>Todo 1</h1></article>");
    expect(changes).toStrictEqual([]);
    expect(errors).toStrictEqual([]);
    expect(requests).toStrictEqual([]);
  });
});
