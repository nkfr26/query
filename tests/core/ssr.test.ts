import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { dehydrate, hydrate } from "../../src/core/hydration.ts";
import { ENTRY, INTERNAL } from "../../src/core/types.ts";
import { defineQueries, infinite } from "../../src/index.ts";
import type { QueryClient } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

interface Todo {
  id: number;
  title: string;
  done: boolean;
}

function todo(id: number, title = "Do Laundry"): Todo {
  return { id, title, done: false };
}

function todoQueries() {
  const fn = vi.fn<(id: number) => Todo>((id) => {
    return todo(id);
  });

  return { fn, queries: defineQueries("todos", { detail: fn }) };
}

function browserClient(): QueryClient {
  return createTestClient({ queries: { staleTime: 60 * 1000 } });
}

function restoreGlobals() {
  vi.useRealTimers();
  vi.unstubAllGlobals();
}

describe("what dehydrate sends", () => {
  afterEach(restoreGlobals);

  it("sends successful entries by their key string and leaves out failed ones", async () => {
    vi.useFakeTimers({ now: 1000 });
    let failing = false;

    const queries = defineQueries("todos", {
      detail: (id: number) => {
        if (id === 2 || failing) {
          throw new Error("password=hunter2");
        }

        return todo(id);
      },
    });

    const server = createTestClient();
    await server.query(queries.detail(1));
    await server.query(queries.detail(2)).catch(() => {});
    await server.query(queries.detail(3));
    failing = true;
    await server.query({ ...queries.detail(3), staleTime: 0 }).catch(() => {});

    expect(dehydrate(server)).toStrictEqual([
      { key: '["todos","detail",1]', data: todo(1), at: 1000 },
    ]);
  });

  it("leaves out invalidated data, which the browser has to fetch again", async () => {
    const { queries } = todoQueries();
    const server = createTestClient();
    server.set(queries.detail(1), todo(1));
    await server.invalidate(queries.detail(1));

    expect(dehydrate(server)).toStrictEqual([]);
  });

  it("leaves out an entry that was removed while observed", () => {
    const { queries } = todoQueries();
    const server = createTestClient();
    const entry = queries.detail(1);
    server.set(entry, todo(1));

    const unobserve = server[INTERNAL].observe_(entry, {
      onQueryUpdate_: vi.fn<() => void>(),
      receive_: vi.fn<() => void>(),
      staleTime_: () => {
        return 0;
      },
    });

    server.remove(entry);
    expect(dehydrate(server)).toStrictEqual([]);
    unobserve();
  });

  it("leaves out an entry that is still being fetched", () => {
    const queries = defineQueries("todos", {
      detail: async (id: number) => {
        await sleep(10);

        return todo(id);
      },
    });

    const server = createTestClient();
    void server.query(queries.detail(1));

    expect(dehydrate(server)).toStrictEqual([]);
  });
});

describe("what hydrate puts in the cache", () => {
  afterEach(restoreGlobals);

  it("lets the browser read received entries without fetching them", async () => {
    const { fn, queries } = todoQueries();

    const listQueries = defineQueries("todo-lists", {
      list: (filters: string, { client }) => {
        const todos = [todo(1), todo(2, "Walk the Dog")];
        client.set(queries.detail(1), todo(1));

        return filters === "all" ? todos : [];
      },
    });

    const server = createTestClient();
    await server.query(listQueries.list("all"));
    fn.mockClear();

    const browser = browserClient();
    hydrate(browser, structuredClone(dehydrate(server)));

    expect(browser.get(queries.detail(1))).toStrictEqual(todo(1));
    await expect(browser.query(queries.detail(1))).resolves.toStrictEqual(todo(1));
    await expect(browser.query(listQueries.list("all"))).resolves.toHaveLength(2);
    expect(fn).not.toHaveBeenCalled();
  });

  it("counts received data as fresh from when the server fetched it", async () => {
    vi.useFakeTimers({ now: 0 });
    const { fn, queries } = todoQueries();
    const server = createTestClient();
    await server.query(queries.detail(1));
    vi.advanceTimersByTime(40 * 1000);

    const browser = browserClient();
    hydrate(browser, dehydrate(server));
    vi.advanceTimersByTime(20 * 1000 - 1);
    await browser.query(queries.detail(1));
    expect(fn).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(1);
    await browser.query(queries.detail(1));
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("keeps data in the browser that is as new as or newer than what arrives", async () => {
    vi.useFakeTimers({ now: 1000 });
    const { queries } = todoQueries();
    const server = createTestClient();
    await server.query(queries.detail(1));
    await server.query(queries.detail(2));
    await server.query(queries.detail(3));
    const sent = dehydrate(server);

    const browser = browserClient();
    browser.set(queries.detail(3), todo(3, "as new in the browser"));
    vi.advanceTimersByTime(1);
    browser.set(queries.detail(1), todo(1, "newer in the browser"));
    hydrate(browser, sent);

    expect(browser.get(queries.detail(1))).toStrictEqual(todo(1, "newer in the browser"));
    expect(browser.get(queries.detail(2))).toStrictEqual(todo(2));
    expect(browser.get(queries.detail(3))).toStrictEqual(todo(3, "as new in the browser"));
  });

  it("keeps the objects of unchanged parts when newer data replaces older", () => {
    vi.useFakeTimers({ now: 1000 });

    const listQueries = defineQueries("todo-lists", {
      list: (filters: string) => {
        return filters === "all" ? [todo(1), todo(2)] : [];
      },
    });

    const browser = browserClient();
    browser.set(listQueries.list("all"), [todo(1), todo(2)]);
    const [first] = browser.get(listQueries.list("all")) ?? [];

    hydrate(browser, [
      { key: '["todo-lists","list","all"]', data: [todo(1), todo(2, "Walk the Dog")], at: 2000 },
    ]);

    const [nextFirst, nextSecond] = browser.get(listQueries.list("all")) ?? [];

    expect(nextFirst).toBe(first);
    expect(nextSecond).toStrictEqual(todo(2, "Walk the Dog"));
  });

  it("drops unread data the client-wide gcTime after its newest arrival", () => {
    vi.useFakeTimers({ now: 0 });
    vi.stubGlobal("window", {});
    const { queries } = todoQueries();
    const browser = createTestClient({ queries: { gcTime: 10 * 60 * 1000 } });

    function arrive(title: string) {
      hydrate(
        browser,
        [1, 2].map((id) => {
          return { key: `["todos","detail",${id}]`, data: todo(id, title), at: Date.now() };
        })
      );
    }

    arrive("older");
    vi.advanceTimersByTime(5 * 60 * 1000);
    arrive("newer");

    vi.advanceTimersByTime(10 * 60 * 1000 - 1);
    expect(browser.get(queries.detail(1))).toStrictEqual(todo(1, "newer"));
    vi.advanceTimersByTime(1);
    expect(browser.get(queries.detail(2))).toBeUndefined();
  });

  it("replaces older data, and keeps the newer of two arrivals before the entry is read", () => {
    vi.useFakeTimers({ now: 1000 });
    const { queries } = todoQueries();
    const browser = browserClient();
    browser.set(queries.detail(1), todo(1, "older in the browser"));
    const older = [{ key: '["todos","detail",2]', data: todo(2, "older"), at: 1000 }];

    const newer = [
      { key: '["todos","detail",1]', data: todo(1, "newer"), at: 2000 },
      { key: '["todos","detail",2]', data: todo(2, "newer"), at: 2000 },
    ];

    hydrate(browser, newer);
    hydrate(browser, older);

    expect(browser.get(queries.detail(1))).toStrictEqual(todo(1, "newer"));
    expect(browser.get(queries.detail(2))).toStrictEqual(todo(2, "newer"));
  });

  it("treats received entries as invalidated after invalidate, and drops them on clear", async () => {
    const { fn, queries } = todoQueries();
    const server = createTestClient();
    await server.query(queries.detail(1));
    await server.query(queries.detail(2));
    const sent = dehydrate(server);
    fn.mockClear();

    const browser = browserClient();
    hydrate(browser, sent);
    await browser.invalidate();
    await browser.query(queries.detail(1));
    expect(fn).toHaveBeenCalledOnce();

    browser.clear();
    expect(browser.get(queries.detail(2))).toBeUndefined();
  });

  it("invalidates every unread received entry when set gets a definition, and none when it gets an entry", async () => {
    const { fn, queries } = todoQueries();
    const server = createTestClient();
    await server.query(queries.detail(1));
    await server.query(queries.detail(2));
    await server.query(queries.detail(3));
    const sent = dehydrate(server);
    fn.mockClear();

    const browser = browserClient();
    hydrate(browser, sent);
    browser.set(queries.detail(1), (old) => {
      return { ...old, done: true };
    });
    await browser.query(queries.detail(2));
    expect(fn).not.toHaveBeenCalled();
    expect(browser.get(queries.detail)).toStrictEqual([
      [queries.detail(1), { ...todo(1), done: true }],
      [queries.detail(2), todo(2)],
    ]);

    browser.set(queries.detail, (old) => {
      return old;
    });
    await browser.query(queries.detail(3));
    expect(fn).toHaveBeenCalledExactlyOnceWith(3, expect.anything());
  });

  it("takes an infinite entry as ordinary data that the next page builds on", async () => {
    const fn = vi.fn<(search: string, context: { pageParam: number }) => string>(
      (search, { pageParam }) => {
        return `${search} page ${pageParam}`;
      }
    );

    const projectQueries = defineQueries("projects", {
      list: infinite({
        fn,
        initialPageParam: 0,
        getNextPageParam: ({ lastPageParam }) => {
          return lastPageParam + 1;
        },
      }),
    });

    const entry = projectQueries.list("react");
    const server = createTestClient();
    await server.query(entry);
    fn.mockClear();

    const browser = browserClient();
    hydrate(browser, structuredClone(dehydrate(server)));
    await entry[ENTRY].definition_.behavior_.fetchNextPage_(browser, entry);

    expect(browser.get(entry)).toStrictEqual({
      pages: ["react page 0", "react page 1"],
      pageParams: [0, 1],
    });
    expect(fn).toHaveBeenCalledOnce();
  });
});

describe("a client on the server", () => {
  afterEach(restoreGlobals);

  it("keeps no timers, whatever gcTime the definitions have", async () => {
    vi.useFakeTimers();

    const queries = defineQueries("todos", {
      detail: {
        fn: (id: number) => {
          if (id === 2) {
            throw new Error("404 Not Found");
          }

          return todo(id);
        },
        gcTime: 1000,
      },
    });

    const server = createTestClient();

    const unobserve = server[INTERNAL].observe_(queries.detail(3), {
      onQueryUpdate_: vi.fn<() => void>(),
      receive_: vi.fn<() => void>(),
      staleTime_: () => {
        return 0;
      },
    });

    await server.query(queries.detail(1));
    await server.query(queries.detail(2)).catch(() => {});
    await server.query(queries.detail(3));
    server.set(queries.detail(4), todo(4));
    await server.invalidate();
    unobserve();

    expect(vi.getTimerCount()).toBe(0);
  });
});
