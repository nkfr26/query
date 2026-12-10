import { setTimeout as sleep } from "node:timers/promises";

import { Suspense, useLayoutEffect, useState, useTransition } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

import { projectQueries } from "../../examples/todos/queries.ts";
import type { ProjectPage } from "../../examples/todos/types.ts";
import { defineQueries, infinite, QueryProvider, useQueries, useQuery } from "../../src/index.ts";
import type { InfiniteData, InfiniteQueryEntry } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { mount } from "../support/mount.tsx";

interface Page {
  items: string[];
  next: number | null;
}

interface Server {
  version: number;
  step: number;
  last: number;
  failing: Set<number>;
}

function pagedQueries(server: Server) {
  const fn = vi.fn<(input: undefined, context: { pageParam: number }) => Promise<Page>>(
    async (_, { pageParam }) => {
      await sleep(5);

      if (server.failing.has(pageParam)) {
        throw new Error(`page ${pageParam} failed`);
      }

      const next = pageParam + server.step;

      return {
        items: [`v${server.version}p${pageParam}`],
        next: next <= server.last ? next : null,
      };
    }
  );

  const queries = defineQueries("projects", {
    list: infinite({
      fn,
      initialPageParam: 0,
      getNextPageParam: ({ lastPage }) => {
        return lastPage.next;
      },
    }),
  });

  const pageParams = () => {
    return fn.mock.calls.map(([, { pageParam }]) => {
      return pageParam;
    });
  };

  return { fn, queries, pageParams };
}

function setup(overrides: Partial<Server> = {}) {
  const server: Server = { version: 1, step: 1, last: 3, failing: new Set(), ...overrides };
  const { fn, queries, pageParams } = pagedQueries(server);
  const client = createTestClient();
  const entry = queries.list();
  const loaded: number[] = [];

  function List() {
    const { data, error, hasNextPage, fetchNextPage } = useQuery(entry);
    const [isPending, startTransition] = useTransition();

    return (
      <>
        <p>
          {data.pages
            .flatMap(({ items }) => {
              return items;
            })
            .join(" ")}
          {error instanceof Error ? ` (${error.message})` : ""}
        </p>
        <button
          type="button"
          onClick={() => {
            startTransition(async () => {
              await fetchNextPage();
              loaded.push(client.get(entry)?.pages.length ?? 0);
            });
          }}
        >
          {`${hasNextPage ? "Load More" : "Nothing more to load"}${isPending ? "..." : ""}`}
        </button>
      </>
    );
  }

  const container = mount(
    <QueryProvider client={client}>
      <ErrorBoundary fallback={<p>There was an error!</p>}>
        <Suspense fallback={<p>loading</p>}>
          <List />
        </Suspense>
      </ErrorBoundary>
    </QueryProvider>
  );

  return {
    server,
    fn,
    client,
    entry,
    loaded,
    pageParams,
    text: () => {
      return container.querySelector("p")?.textContent;
    },
    button: () => {
      return container.querySelector("button")?.textContent;
    },
    loadMore: () => {
      container.querySelector("button")?.click();
    },
  };
}

async function shown(view: ReturnType<typeof setup>, text: string) {
  await vi.waitFor(() => {
    expect(view.text()).toBe(text);
  });
}

describe("infinite queries in useQuery", () => {
  it("keeps the pages as { pages, pageParams } and adds one page per fetchNextPage", async () => {
    const view = setup();
    await shown(view, "v1p0");

    view.loadMore();
    await shown(view, "v1p0 v1p1");

    expect(view.client.get(view.entry)).toStrictEqual({
      pages: [
        { items: ["v1p0"], next: 1 },
        { items: ["v1p1"], next: 2 },
      ],
      pageParams: [0, 1],
    });
  });

  it("adds one page when Load More is pressed twice in a row", async () => {
    const view = setup();
    await shown(view, "v1p0");

    view.loadMore();
    view.loadMore();
    await vi.waitFor(() => {
      expect(view.loaded).toStrictEqual([2, 2]);
    });
    await sleep(30);

    expect(view.text()).toBe("v1p0 v1p1");
    expect(view.pageParams()).toStrictEqual([0, 1]);
  });

  it("refetches every page from the first, recomputing getNextPageParam for each", async () => {
    const view = setup({ last: 9 });
    await shown(view, "v1p0");
    view.loadMore();
    await shown(view, "v1p0 v1p1");

    view.server.version = 2;
    view.server.step = 5;
    await view.client.invalidate(view.entry);

    expect(view.client.get(view.entry)?.pageParams).toStrictEqual([0, 5]);
    await shown(view, "v2p0 v2p5");
    expect(view.pageParams()).toStrictEqual([0, 1, 0, 5]);
  });

  it("stops a refetch at the page after which getNextPageParam returns null", async () => {
    const view = setup();
    await shown(view, "v1p0");
    view.loadMore();
    await shown(view, "v1p0 v1p1");

    view.server.version = 2;
    view.server.last = 0;
    await view.client.invalidate(view.entry);

    await shown(view, "v2p0");
    expect(view.button()).toBe("Nothing more to load");
  });

  it("waits for a running refetch, then fetches the page after the refetched ones", async () => {
    const view = setup();
    await shown(view, "v1p0");
    await sleep(20);

    view.server.version = 2;
    const refetched = view.client.invalidate(view.entry);
    view.loadMore();
    await refetched;

    expect(view.loaded).toStrictEqual([]);
    await vi.waitFor(() => {
      expect(view.loaded).toStrictEqual([2]);
    });
    await shown(view, "v2p0 v2p1");
    expect(view.pageParams()).toStrictEqual([0, 0, 1]);
  });

  it("refetches invalidated pages before it adds the next page", async () => {
    const view = setup();
    await shown(view, "v1p0");
    await sleep(20);

    view.server.version = 2;
    view.server.failing.add(0);
    await view.client.invalidate(view.entry);
    await shown(view, "v1p0 (page 0 failed)");

    view.server.failing.delete(0);
    view.loadMore();

    await shown(view, "v2p0 v2p1");
    expect(view.pageParams()).toStrictEqual([0, 0, 0, 1]);
  });

  it("refetches from page 1 and then adds the next page when invalidated during a next-page fetch", async () => {
    const view = setup();
    await shown(view, "v1p0");

    view.loadMore();
    view.server.version = 2;
    await view.client.invalidate(view.entry);

    expect(view.client.get(view.entry)?.pageParams).toStrictEqual([0]);
    expect(view.loaded).toStrictEqual([]);
    await vi.waitFor(() => {
      expect(view.loaded).toStrictEqual([2]);
    });
    await shown(view, "v2p0 v2p1");
    expect(view.pageParams()).toStrictEqual([0, 1, 0, 1]);
    expect(view.fn.mock.calls[1]?.[1]).toHaveProperty("signal.aborted", true);
  });

  it("keeps the pages and fills error when the next page fails, without the Error Boundary", async () => {
    const view = setup({ failing: new Set([1]) });
    await shown(view, "v1p0");

    view.loadMore();
    await vi.waitFor(() => {
      expect(view.loaded).toStrictEqual([1]);
    });

    await shown(view, "v1p0 (page 1 failed)");

    view.server.failing.clear();
    view.loadMore();
    await shown(view, "v1p0 v1p1");
  });

  it("has no next page when getNextPageParam returns null, and then fetches nothing", async () => {
    const view = setup({ last: 1 });
    await shown(view, "v1p0");
    expect(view.button()).toBe("Load More");

    view.loadMore();
    await shown(view, "v1p0 v1p1");
    await vi.waitFor(() => {
      expect(view.button()).toBe("Nothing more to load");
    });

    view.loadMore();
    await vi.waitFor(() => {
      expect(view.loaded).toStrictEqual([2, 2]);
    });
    expect(view.pageParams()).toStrictEqual([0, 1]);
  });

  it("treats undefined from getNextPageParam as no next page", async () => {
    const client = createTestClient();

    const queries = defineQueries("projects", {
      list: infinite({
        fn: (_, { pageParam }): ProjectPage => {
          return { data: [{ id: pageParam, name: "Project 0" }] };
        },
        initialPageParam: 0,
        getNextPageParam: ({ lastPage }) => {
          return lastPage.nextCursor;
        },
      }),
    });

    function More() {
      const { hasNextPage } = useQuery(queries.list());

      return <p>{String(hasNextPage)}</p>;
    }

    const container = mount(
      <QueryProvider client={client}>
        <Suspense>
          <More />
        </Suspense>
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(container.textContent).toBe("false");
    });
  });

  it("commits a component that reads only hasNextPage when the last page arrives", async () => {
    const { queries } = pagedQueries({ version: 1, step: 1, last: 1, failing: new Set() });
    const entry = queries.list();

    function More() {
      const { hasNextPage } = useQuery(entry);

      return <p>{String(hasNextPage)}</p>;
    }

    function Loader() {
      const { fetchNextPage } = useQuery(entry);
      const [, startTransition] = useTransition();

      return (
        <button
          type="button"
          onClick={() => {
            startTransition(async () => {
              await fetchNextPage();
            });
          }}
        >
          load
        </button>
      );
    }

    const container = mount(
      <QueryProvider client={createTestClient()}>
        <Suspense>
          <More />
          <Loader />
        </Suspense>
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("true");
    });

    container.querySelector("button")?.click();

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("false");
    });
  });

  it("keeps fetchNextPage the same function while the entry and the client stay", async () => {
    const { queries } = pagedQueries({ version: 1, step: 1, last: 3, failing: new Set() });
    const entry = queries.list();
    const seen = new Set<() => Promise<void>>();

    function Pages() {
      const { data, fetchNextPage } = useQuery(entry);
      const [, startTransition] = useTransition();
      seen.add(fetchNextPage);

      return (
        <button
          type="button"
          onClick={() => {
            startTransition(async () => {
              await fetchNextPage();
            });
          }}
        >
          {data.pages.length}
        </button>
      );
    }

    const container = mount(
      <QueryProvider client={createTestClient()}>
        <Suspense>
          <Pages />
        </Suspense>
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(container.textContent).toBe("1");
    });

    container.querySelector("button")?.click();
    await vi.waitFor(() => {
      expect(container.textContent).toBe("2");
    });

    expect(seen.size).toBe(1);
  });

  it("keeps the fetchNextPage of an entry in useQueries while another entry changes, which gets a new one", async () => {
    const feeds = defineQueries("feeds", {
      feed: infinite({
        fn: async (name: string, { pageParam }: { readonly pageParam: number }) => {
          await sleep(5);

          return { items: [`${name}${pageParam}`], next: null };
        },
        initialPageParam: 0,
        getNextPageParam: ({ lastPage }) => {
          return lastPage.next;
        },
      }),
    });

    const seen = new Set<() => Promise<void>>();
    const changed = new Set<unknown>();

    function Feeds() {
      const [other, setOther] = useState("b");
      const [, startTransition] = useTransition();
      const [first, second] = useQueries([feeds.feed("a"), feeds.feed(other)]);

      // a render that React throws away may hold functions that no commit shows
      useLayoutEffect(() => {
        seen.add(first.fetchNextPage);
        changed.add(second.fetchNextPage);
      });

      return (
        <button
          type="button"
          onClick={() => {
            startTransition(() => {
              setOther("c");
            });
          }}
        >
          {second.data.pages[0]?.items.join("")}
        </button>
      );
    }

    const container = mount(
      <QueryProvider client={createTestClient()}>
        <Suspense>
          <Feeds />
        </Suspense>
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(container.textContent).toBe("b0");
    });

    container.querySelector("button")?.click();
    await vi.waitFor(() => {
      expect(container.textContent).toBe("c0");
    });

    expect(seen.size).toBe(1);
    expect([...changed]).toStrictEqual([expect.any(Function), expect.any(Function)]);
  });

  it("fetches the next page into the client that the QueryProvider holds now", async () => {
    const { queries } = pagedQueries({ version: 1, step: 1, last: 3, failing: new Set() });
    const entry = queries.list();
    const first = createTestClient();
    const second = createTestClient();
    await first.query(entry);
    await second.query(entry);

    function Pages() {
      const { fetchNextPage } = useQuery(entry);
      const [, startTransition] = useTransition();

      return (
        <button
          type="button"
          onClick={() => {
            startTransition(async () => {
              await fetchNextPage();
            });
          }}
        >
          load
        </button>
      );
    }

    function App() {
      const [client, setClient] = useState(first);

      return (
        <QueryProvider client={client}>
          <Suspense>
            <Pages />
          </Suspense>
          <button
            type="button"
            onClick={() => {
              setClient(second);
            }}
          >
            switch
          </button>
        </QueryProvider>
      );
    }

    const container = mount(<App />);
    await sleep(20);
    const [load, switchClient] = container.querySelectorAll("button");
    switchClient?.click();
    await sleep(20);
    load?.click();

    await vi.waitFor(() => {
      expect(second.get(entry)?.pages).toHaveLength(2);
    });
    expect(first.get(entry)?.pages).toHaveLength(1);
  });

  it("does not fetch a next page after clear() for a call made before it", async () => {
    const view = setup();
    await shown(view, "v1p0");

    view.loadMore();
    view.client.clear();
    void view.client.query(view.entry);
    await vi.waitFor(() => {
      expect(view.loaded).toHaveLength(1);
    });
    await shown(view, "v1p0");
    await sleep(30);

    expect(view.pageParams()).toStrictEqual([0, 1, 0]);
    expect(view.text()).toBe("v1p0");
  });
});

describe("the properties of a result", () => {
  it("has fetchNextPage and hasNextPage only for an infinite entry, also when spread", async () => {
    const { queries } = pagedQueries({ version: 1, step: 1, last: 3, failing: new Set() });

    const todoQueries = defineQueries("todos", {
      detail: (id: number) => {
        return { id };
      },
    });

    function Keys() {
      const [plain, paged] = useQueries([todoQueries.detail(1), queries.list()]);

      return (
        <>
          <p>
            {Object.keys({ ...plain })
              .toSorted()
              .join(",")}
          </p>
          <p>
            {Object.keys({ ...paged })
              .toSorted()
              .join(",")}
          </p>
        </>
      );
    }

    const container = mount(
      <QueryProvider client={createTestClient()}>
        <Suspense>
          <Keys />
        </Suspense>
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(
        [...container.querySelectorAll("p")].map((element) => {
          return element.textContent;
        })
      ).toStrictEqual([
        "confirmed,data,error,isFetching",
        "confirmed,data,error,fetchNextPage,hasNextPage,isFetching",
      ]);
    });
  });
});

describe("infinite query types", () => {
  it("infers lastPage from fn and the data from the pages", () => {
    expectTypeOf(projectQueries.list()).toEqualTypeOf<
      InfiniteQueryEntry<InfiniteData<ProjectPage, number>>
    >();

    defineQueries("projects", {
      list: infinite({
        fn: async (cursor: string, { pageParam }) => {
          await sleep(0);

          return { cursor, items: [pageParam] };
        },
        initialPageParam: 0,
        getNextPageParam: ({ lastPage, lastPageParam, allPages, allPageParams }) => {
          expectTypeOf(lastPage).toEqualTypeOf<{ cursor: string; items: number[] }>();
          expectTypeOf(lastPageParam).toEqualTypeOf<number>();
          expectTypeOf(allPages).toEqualTypeOf<{ cursor: string; items: number[] }[]>();
          expectTypeOf(allPageParams).toEqualTypeOf<number[]>();

          return allPages.length;
        },
      }),
    });
  });

  it("gives fetchNextPage and hasNextPage only to infinite entries", () => {
    const todoQueries = defineQueries("todos", {
      detail: (id: number) => {
        return { id };
      },
    });

    const useTypeChecks = () => {
      const projects = useQuery(projectQueries.list());

      const selected = useQuery({
        ...projectQueries.list(),
        select: (data) => {
          return data.pages.length;
        },
      });

      const todo = useQuery(todoQueries.detail(1));

      expectTypeOf(projects.data).toEqualTypeOf<InfiniteData<ProjectPage, number>>();
      expectTypeOf(projects.fetchNextPage).toEqualTypeOf<() => Promise<void>>();
      expectTypeOf(projects.hasNextPage).toEqualTypeOf<boolean>();
      expectTypeOf(selected.data).toEqualTypeOf<number>();
      expectTypeOf(selected.hasNextPage).toEqualTypeOf<boolean>();
      // @ts-expect-error a plain entry has no next page
      expectTypeOf(todo.fetchNextPage).toBeFunction();
      // @ts-expect-error a plain entry has no next page
      expectTypeOf(todo.hasNextPage).toBeBoolean();

      const [listed, pages] = useQueries([todoQueries.detail(1), projectQueries.list()]);

      expectTypeOf(listed.data).toEqualTypeOf<{ id: number }>();
      expectTypeOf(pages.data).toEqualTypeOf<InfiniteData<ProjectPage, number>>();
      expectTypeOf(pages.fetchNextPage).toEqualTypeOf<() => Promise<void>>();
      expectTypeOf(pages.hasNextPage).toEqualTypeOf<boolean>();
      // @ts-expect-error a plain element has no next page
      expectTypeOf(listed.fetchNextPage).toBeFunction();
    };

    expectTypeOf(useTypeChecks).toBeFunction();
  });

  it("rejects an fn written TanStack-style as ({ signal }) => ...", () => {
    const mistakeQueries = defineQueries("mistake", {
      list: infinite({
        // @ts-expect-error { signal } would be the input, which infinite takes as unknown
        fn: ({ signal }) => {
          return signal !== undefined;
        },
        initialPageParam: 0,
        getNextPageParam: () => {
          return null;
        },
      }),
    });

    expectTypeOf(mistakeQueries.list).parameters.toEqualTypeOf<[input?: unknown]>();
  });
});
