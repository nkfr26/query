import { describe, expect, it, vi } from "vite-plus/test";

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
  it("fetches only the first page into { pages, pageParams }", async () => {
    const { fn, queries } = pagedQueries(() => {
      return 1;
    });

    const client = createTestClient();

    await expect(client.query(queries.list("react"))).resolves.toStrictEqual({
      pages: [{ items: ["react v1p0"], next: 1 }],
      pageParams: [0],
    });
    expect(fn).toHaveBeenCalledOnce();
  });

  it("refetches as many pages as it holds, in order from the first", async () => {
    let version = 1;

    const { fn, queries } = pagedQueries(() => {
      return version;
    });

    const client = createTestClient();
    const entry = queries.list("react");

    client.set(entry, {
      pages: [
        { items: ["old 0"], next: 1 },
        { items: ["old 1"], next: 2 },
      ],
      pageParams: [0, 1],
    });
    version = 2;
    await client.invalidate(entry);

    await expect(client.query(entry)).resolves.toStrictEqual({
      pages: [
        { items: ["react v2p0"], next: 1 },
        { items: ["react v2p1"], next: 2 },
      ],
      pageParams: [0, 1],
    });
    expect(
      fn.mock.calls.map(([, { pageParam }]) => {
        return pageParam;
      })
    ).toStrictEqual([0, 1]);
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
