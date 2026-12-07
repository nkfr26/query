import { setTimeout as sleep } from "node:timers/promises";

import { describe, expect, it, vi } from "vite-plus/test";

import { ENTRY, INTERNAL } from "../../src/core/types.ts";
import { defineQueries, infinite } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

interface Page {
  items: string[];
  next: number | null;
}

function pagedQueries(version: () => number) {
  const fn = vi.fn<(input: string, context: { pageParam: number }) => Promise<Page>>(
    async (search, { pageParam }) => {
      await Promise.resolve();

      return { items: [`${search} v${version()}p${pageParam}`], next: pageParam + 1 };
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

  return { fn, queries };
}

describe("infinite queries in the client", () => {
  it("refetches only the first page when the data holds no pages", async () => {
    const fn = vi.fn<(_: undefined, context: { pageParam: number }) => Page>((_, { pageParam }) => {
      return { items: [`p${pageParam}`], next: pageParam < 2 ? pageParam + 1 : null };
    });

    const queries = defineQueries("projects", {
      list: infinite({
        fn,
        initialPageParam: 0,
        getNextPageParam: ({ lastPage }) => {
          return lastPage.next;
        },
      }),
    });

    const client = createTestClient();
    client.set(queries.list(), { pages: [], pageParams: [] });
    await client.invalidate(queries.list());

    await expect(client.query(queries.list())).resolves.toStrictEqual({
      pages: [{ items: ["p0"], next: 1 }],
      pageParams: [0],
    });
  });

  it("fetches no more pages once set aborts the refetch", async () => {
    const { fn, queries } = pagedQueries(() => {
      return 2;
    });

    const client = createTestClient();
    const entry = queries.list("react");
    const written = { pages: [{ items: ["written"], next: null }], pageParams: [0] };

    client.set(entry, {
      pages: [
        { items: ["old 0"], next: 1 },
        { items: ["old 1"], next: 2 },
      ],
      pageParams: [0, 1],
    });
    await client.invalidate(entry);
    const refetched = client.query(entry);
    client.set(entry, written);

    await expect(refetched).resolves.toStrictEqual(written);
    await sleep(20);
    expect(fn).toHaveBeenCalledOnce();
  });

  it("fetches no next page of a removed entry, even after remove aborts one", async () => {
    const { fn, queries } = pagedQueries(() => {
      return 1;
    });

    const client = createTestClient();
    const entry = queries.list("react");

    const fetchNextPage = async () => {
      await entry[ENTRY].definition.behavior.fetchNextPage(client, entry);
    };

    await client.query(entry);

    client[INTERNAL].observe(entry, {
      deliver: vi.fn<() => void>(),
      receive: vi.fn<() => void>(),
      staleTime: () => {
        return 0;
      },
    });

    const fetching = fetchNextPage();
    client.remove(entry);
    await fetching;
    await fetchNextPage();

    expect(fn).toHaveBeenCalledTimes(2);
    expect(client.get(entry)).toStrictEqual({
      pages: [{ items: ["react v1p0"], next: 1 }],
      pageParams: [0],
    });
  });

  it("fails the fetch when fn returns undefined for a page", async () => {
    const queries = defineQueries("projects", {
      list: infinite({
        fn: vi.fn<() => Page | undefined>(),
        initialPageParam: 0,
        getNextPageParam: ({ lastPage }) => {
          return lastPage?.next;
        },
      }),
    });

    await expect(createTestClient().query(queries.list())).rejects.toThrow("returned undefined");
  });
});

function pagedDefinition() {
  return infinite({
    fn: (search: string, { pageParam }) => {
      return { items: [`${search} p${pageParam}`], next: pageParam + 1 };
    },
    initialPageParam: 0,
    getNextPageParam: ({ lastPage }) => {
      return lastPage.next;
    },
  });
}

function contextOf() {
  return { signal: new AbortController().signal, client: createTestClient() };
}

describe("the behavior infinite gives a definition", () => {
  const firstPage = { pages: [{ items: ["react p0"], next: 1 }], pageParams: [0] };

  it("has no next page when the data holds no pages", () => {
    expect(pagedDefinition()[INTERNAL].hasNextPage({ pages: [], pageParams: [] })).toBeFalsy();
  });

  it("fetches the first page when asked for the next page without data", async () => {
    await expect(
      pagedDefinition()[INTERNAL].fetch("react", contextOf(), undefined, "next-page")
    ).resolves.toStrictEqual(firstPage);
  });

  it("gives an fn that fetches the first page", async () => {
    await expect(pagedDefinition().fn("react", contextOf())).resolves.toStrictEqual(firstPage);
  });
});
