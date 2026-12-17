import { setTimeout as sleep } from "node:timers/promises";

import { Suspense, useTransition } from "react";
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
  const errors: unknown[] = [];

  const client = createTestClient({
    queries: {
      onError: (error) => {
        errors.push(error);
      },
    },
  });

  const entry = queries.list();
  const loaded: number[] = [];

  function List() {
    const { data, hasNextPage, fetchNextPage } = useQuery(entry);
    const [isPending, startTransition] = useTransition();

    return (
      <>
        <p>
          {data.pages
            .flatMap(({ items }) => {
              return items;
            })
            .join(" ")}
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
    errors,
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
  it("refetches invalidated pages before it adds the next page", async () => {
    const view = setup();
    await shown(view, "v1p0");
    await sleep(20);

    view.server.version = 2;
    view.server.failing.add(0);
    await view.client.invalidate(view.entry);
    await vi.waitFor(() => {
      expect(view.errors).toStrictEqual([new Error("page 0 failed")]);
    });
    expect(view.text()).toBe("v1p0");

    view.server.failing.delete(0);
    view.loadMore();

    await shown(view, "v2p0 v2p1");
    expect(view.pageParams()).toStrictEqual([0, 0, 0, 1]);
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
      const todo = useQuery(todoQueries.detail(1));

      expectTypeOf(projects.data).toEqualTypeOf<InfiniteData<ProjectPage, number>>();
      expectTypeOf(projects.fetchNextPage).toEqualTypeOf<() => Promise<void>>();
      expectTypeOf(projects.hasNextPage).toEqualTypeOf<boolean>();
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
