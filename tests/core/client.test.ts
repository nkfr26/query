import { afterEach, describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

import { hydrate } from "../../src/core/hydration.ts";
import { ENTRY, INTERNAL } from "../../src/core/types.ts";
import { createQueryClient, defineMutation, defineQueries } from "../../src/index.ts";
import type { QueryClient, QueryClientOptions, QueryEntry } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

interface Todo {
  id: number;
  title: string;
  done: boolean;
}

function todo(id: number, title = "Do Laundry"): Todo {
  return { id, title, done: false };
}

function fetchTodo(id: number): Todo {
  return todo(id);
}

type OnError = NonNullable<NonNullable<QueryClientOptions["queries"]>["onError"]>;

function restoreGlobals() {
  vi.useRealTimers();
  vi.unstubAllGlobals();
}

function controlledFetches<T>() {
  const calls: {
    signal: AbortSignal;
    resolve: (value: T) => void;
    reject: (error: Error) => void;
  }[] = [];

  const fn = vi.fn<(input: number, context: { signal: AbortSignal }) => Promise<T>>(
    async (_, { signal }) => {
      const { promise, resolve, reject } = Promise.withResolvers<T>();
      calls.push({ signal, resolve, reject });

      return await promise;
    }
  );

  return { fn, calls };
}

function observe<T>(client: QueryClient, entry: QueryEntry<T>) {
  const notifications: { data: T | undefined; fetching: boolean; urgent: boolean }[] = [];

  const unobserve = client[INTERNAL].observe(entry, {
    deliver: ({ settled, fetch }, urgent) => {
      notifications.push({
        data: settled.kind === "data" ? settled.data : undefined,
        fetching: fetch !== null,
        urgent,
      });
    },
    receive: vi.fn<() => void>(),
    staleTime: () => {
      return 0;
    },
  });

  return { notifications, unobserve };
}

describe("client.query", () => {
  afterEach(restoreGlobals);

  it("calls fn once for concurrent queries of the same entry", async () => {
    const fn = vi.fn<typeof fetchTodo>(fetchTodo);

    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();

    const [first, second] = await Promise.all([
      client.query(todoQueries.detail(1)),
      client.query(todoQueries.detail(1)),
    ]);

    expect(fn).toHaveBeenCalledOnce();
    expect(second).toBe(first);
  });

  it("returns fresh data without fetching and fetches once it is stale", async () => {
    vi.useFakeTimers();

    let title = "Do Laundry";

    const fn = vi.fn<typeof fetchTodo>((id) => {
      return todo(id, title);
    });

    const todoQueries = defineQueries("todos", { detail: { fn, staleTime: 5000 } });
    const client = createTestClient();

    await client.query(todoQueries.detail(1));
    title = "Buy Milk";
    vi.advanceTimersByTime(4999);
    await expect(client.query(todoQueries.detail(1))).resolves.toStrictEqual(todo(1));
    vi.advanceTimersByTime(1);
    await expect(
      client.query({ ...todoQueries.detail(1), staleTime: Infinity })
    ).resolves.toStrictEqual(todo(1));
    await expect(client.query(todoQueries.detail(1))).resolves.toStrictEqual(todo(1, "Buy Milk"));
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("returns fresh data without waiting for a running fetch", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: { fn, staleTime: 60_000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    client[INTERNAL].fetch(todoQueries.detail(1));

    await expect(client.query(todoQueries.detail(1))).resolves.toStrictEqual(todo(1));
    await expect(
      client.query({ ...todoQueries.detail(1), staleTime: Infinity })
    ).resolves.toStrictEqual(todo(1));
    expect(calls).toHaveLength(1);
  });

  it("waits for the refetch of invalidated data, even with staleTime Infinity", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: { fn, staleTime: 60_000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    const { unobserve } = observe(client, todoQueries.detail(1));
    const invalidated = client.invalidate(todoQueries.detail(1));

    const ensured = client.query({ ...todoQueries.detail(1), staleTime: Infinity });
    calls[0]?.resolve(todo(1, "Buy Milk"));
    await expect(ensured).resolves.toStrictEqual(todo(1, "Buy Milk"));
    await invalidated;
    unobserve();
  });

  it("refetches data whose refetch after invalidate failed, even within staleTime", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: { fn, staleTime: 60_000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    const { unobserve } = observe(client, todoQueries.detail(1));
    const invalidated = client.invalidate(todoQueries.detail(1));
    calls[0]?.reject(new Error("offline"));
    await invalidated;

    const queried = client.query(todoQueries.detail(1));
    calls[1]?.resolve(todo(1, "Buy Milk"));
    await expect(queried).resolves.toStrictEqual(todo(1, "Buy Milk"));
    expect(calls).toHaveLength(2);
    unobserve();
  });

  it("refetches with the client staleTime of 0 by default", async () => {
    const fn = vi.fn<typeof fetchTodo>(fetchTodo);
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();

    await client.query(todoQueries.detail(1));
    await client.query(todoQueries.detail(1));
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("fetches an entry whose fetch failed, even with staleTime Infinity", async () => {
    let fail = true;

    const todoQueries = defineQueries("todos", {
      detail: (id: number) => {
        if (fail) {
          throw new Error("500 Internal Server Error");
        }

        return todo(id);
      },
    });

    const client = createTestClient();
    await expect(client.query(todoQueries.detail(1))).rejects.toThrow(Error);
    fail = false;

    await expect(
      client.query({ ...todoQueries.detail(1), staleTime: Infinity })
    ).resolves.toStrictEqual(todo(1));
  });

  it("rejects with the original error when fn fails", async () => {
    const error = new Error("404 Not Found");

    const todoQueries = defineQueries("todos", {
      detail: () => {
        throw error;
      },
    });

    await expect(createTestClient().query(todoQueries.detail(1))).rejects.toBe(error);
  });

  it("treats fn returning undefined as a failure that names the entry", async () => {
    const onError = vi.fn<OnError>();

    const todoQueries = defineQueries("todos", {
      detail: (id: number) => {
        return [todo(2)].find((item) => {
          return item.id === id;
        });
      },
    });

    const client = createTestClient({ queries: { onError } });

    await expect(client.query(todoQueries.detail(1))).rejects.toThrow('["todos","detail",1]');
    expect(client.get(todoQueries.detail(1))).toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("rejects a select option on the entry it is given", () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });

    const query = async () => {
      await createTestClient().query({
        ...todoQueries.detail(1),
        // @ts-expect-error select is a per-screen option of useQuery
        select: (data: Todo) => {
          return data.title;
        },
      });
    };

    expectTypeOf(query).toBeFunction();
  });
});

describe("client method types", () => {
  it("accept only the scope levels each method takes", () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });
    const client = createTestClient();

    const misuse = async () => {
      // @ts-expect-error get takes a definition or an entry, not a namespace
      client.get(todoQueries);
      // @ts-expect-error a definition takes an updater, not a value
      client.set(todoQueries.detail, todo(1));
      // @ts-expect-error query takes an entry, not a definition
      await client.query(todoQueries.detail);
      // @ts-expect-error predicate selects entries of a definition, not of a namespace
      await client.invalidate(todoQueries, {
        predicate: () => {
          return true;
        },
      });
    };

    expectTypeOf(misuse).toBeFunction();
  });
});

describe("queries.onError", () => {
  it("is called once per failed fetch with the entry and whether data exists", async () => {
    const onError = vi.fn<OnError>();
    const error = new Error("500 Internal Server Error");
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient({ queries: { onError } });

    const waiters = [client.query(todoQueries.detail(1)), client.query(todoQueries.detail(1))];
    calls[0]?.reject(error);
    await Promise.allSettled(waiters);

    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenLastCalledWith(error, {
      entry: todoQueries.detail(1),
      hasData: false,
    });
  });

  it("passes hasData when a refetch of an entry with data fails", async () => {
    const onError = vi.fn<OnError>();
    const error = new Error("500 Internal Server Error");
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient({ queries: { onError } });
    client.set(todoQueries.detail(1), todo(1));

    const refetch = client.query(todoQueries.detail(1));
    calls[0]?.reject(error);

    await expect(refetch).rejects.toBe(error);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenLastCalledWith(error, {
      entry: todoQueries.detail(1),
      hasData: true,
    });
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
  });
});

describe("aborting a running fetch", () => {
  it("invalidate aborts, refetches, and gives waiters the new result", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();

    const waiter = client.query(todoQueries.detail(1));
    const invalidated = client.invalidate(todoQueries.detail(1));

    expect(calls[0]?.signal.aborted).toBeTruthy();
    expect(fn).toHaveBeenCalledTimes(2);

    calls[1]?.resolve(todo(1, "new"));
    calls[0]?.resolve(todo(1, "old"));

    await expect(waiter).resolves.toStrictEqual(todo(1, "new"));
    await invalidated;
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1, "new"));
  });

  it("settles the promise of an aborted fetch only when the refetch that replaced it ends", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    const { promise } = client[INTERNAL].fetch(todoQueries.detail(1));
    const settled = vi.fn<() => void>();
    void promise.then(settled);

    void client.invalidate(todoQueries.detail(1));
    calls[0]?.resolve(todo(1, "old"));
    await Promise.resolve();
    await Promise.resolve();

    expect(settled).not.toHaveBeenCalled();

    calls[1]?.resolve(todo(1, "new"));
    await promise;

    expect(client[INTERNAL].read(todoQueries.detail(1)).settled).toMatchObject({
      kind: "data",
      data: todo(1, "new"),
    });
  });

  it("set aborts without refetching and gives waiters the written value", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();

    const waiter = client.query(todoQueries.detail(1));
    client.set(todoQueries.detail(1), todo(1, "written"));

    expect(calls[0]?.signal.aborted).toBeTruthy();
    await expect(waiter).resolves.toStrictEqual(todo(1, "written"));

    calls[0]?.resolve(todo(1, "old"));
    await Promise.resolve();

    expect(fn).toHaveBeenCalledOnce();
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1, "written"));
  });

  it("clear rejects a waiter for the refetch of an entry with data", async () => {
    const { fn } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));

    const waiter = client.query(todoQueries.detail(1));
    client.clear();

    await expect(waiter).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
  });

  it("clear aborts, rejects waiters, and keeps earlier fetches out of the cache", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const listResponse = Promise.withResolvers<Todo[]>();
    let listDone = false;

    const todoQueries = defineQueries("todos", {
      list: async (_, { client }) => {
        const todos = await listResponse.promise;

        for (const item of todos) {
          client.set(todoQueries.detail(item.id), item);
        }

        listDone = true;

        return todos;
      },
      detail: fn,
    });

    const client = createTestClient();

    const detail = client.query(todoQueries.detail(1));
    const list = client.query(todoQueries.list());
    client.clear();

    expect(calls[0]?.signal.aborted).toBeTruthy();
    await expect(detail).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
    await expect(list).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));

    calls[0]?.resolve(todo(1, "before clear"));
    listResponse.resolve([todo(1, "before clear")]);
    await vi.waitFor(() => {
      expect(listDone).toBeTruthy();
    });

    expect(client.get(todoQueries.detail(1))).toBeUndefined();
    expect(client.get(todoQueries.list())).toBeUndefined();
  });
});

describe("client.invalidate", () => {
  it("refetches shown entries, marks the rest stale, and resolves after the refetch", async () => {
    const fn = vi.fn<typeof fetchTodo>(fetchTodo);
    const todoQueries = defineQueries("todos", { detail: { fn, staleTime: Infinity } });
    const client = createTestClient();
    await client.query(todoQueries.detail(1));
    await client.query(todoQueries.detail(2));
    observe(client, todoQueries.detail(1));
    fn.mockClear();

    await client.invalidate(todoQueries);

    expect(
      fn.mock.calls.map(([id]) => {
        return id;
      })
    ).toStrictEqual([1]);

    await client.query(todoQueries.detail(2));

    expect(
      fn.mock.calls.map(([id]) => {
        return id;
      })
    ).toStrictEqual([1, 2]);
  });

  it("resolves even when the refetch fails", async () => {
    const onError = vi.fn<OnError>();
    let fail = false;

    const todoQueries = defineQueries("todos", {
      detail: (id: number) => {
        if (fail) {
          throw new Error("500 Internal Server Error");
        }

        return todo(id);
      },
    });

    const client = createTestClient({ queries: { onError } });
    await client.query(todoQueries.detail(1));
    observe(client, todoQueries.detail(1));
    fail = true;

    await expect(client.invalidate()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
  });

  it("selects entries of a definition with predicate", async () => {
    const fn = vi.fn<(filters: string) => Todo[]>(() => {
      return [];
    });

    const todoQueries = defineQueries("todos", { list: fn });
    const client = createTestClient();

    for (const filters of ["all", "done"]) {
      client.set(todoQueries.list(filters), []);
      observe(client, todoQueries.list(filters));
    }

    await client.invalidate(todoQueries.list, {
      predicate: ({ input }) => {
        return input !== "all";
      },
    });

    expect(
      fn.mock.calls.map(([filters]) => {
        return filters;
      })
    ).toStrictEqual(["done"]);
  });
});

describe("client.get and client.set", () => {
  it("returns [entry, data] pairs for a definition", async () => {
    const todoQueries = defineQueries("todos", {
      detail: (id: number) => {
        if (id === 3) {
          throw new Error("404 Not Found");
        }

        return todo(id);
      },
    });

    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    await client.query(todoQueries.detail(2));
    await client.query(todoQueries.detail(3)).catch(() => {});

    const pairs = client.get(todoQueries.detail);

    expectTypeOf(pairs).toEqualTypeOf<[QueryEntry<Todo, number>, Todo][]>();
    expectTypeOf(client.get(todoQueries.detail(1))).toEqualTypeOf<Todo | undefined>();
    expect(pairs).toStrictEqual([
      [todoQueries.detail(1), todo(1)],
      [todoQueries.detail(2), todo(2)],
    ]);

    for (const [entry, data] of pairs) {
      expect(client.get(entry)).toBe(data);
    }
  });

  it("applies an updater only to entries with data, with each entry's input", async () => {
    const updater = vi.fn<(old: Todo[], context: { input: string }) => Todo[]>((old, { input }) => {
      return [...old, todo(old.length + 1, input)];
    });

    const todoQueries = defineQueries("todos", {
      list: (filters: string) => {
        if (filters === "failed") {
          throw new Error("500 Internal Server Error");
        }

        const todos: Todo[] = [];

        return todos;
      },
    });

    const client = createTestClient();
    client.set(todoQueries.list("all"), [todo(1)]);
    await client.query(todoQueries.list("failed")).catch(() => {});
    observe(client, todoQueries.list("shown"));

    client.set(todoQueries.list, updater);
    client.set(todoQueries.list("missing"), updater);

    expect(updater).toHaveBeenCalledOnce();
    expect(client.get(todoQueries.list("all"))).toStrictEqual([todo(1), todo(2, "all")]);
    expect(client.get(todoQueries.list("failed"))).toBeUndefined();
    expect(client.get(todoQueries.list("shown"))).toBeUndefined();
    expect(client.get(todoQueries.list("missing"))).toBeUndefined();
  });

  it("writes no undefined, so the entry keeps its data", () => {
    const findTodo = (id: number) => {
      return [todo(1)].find((item) => {
        return item.id === id;
      });
    };

    const todoQueries = defineQueries("todos", { detail: findTodo });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));

    client.set(todoQueries.detail(1), undefined);
    client.set(todoQueries.detail, (_old, { input }) => {
      return findTodo(input + 1);
    });

    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
  });

  it("lets updates write undefined without losing the invalidates of the mutation", async () => {
    const fn = vi.fn<(id: number) => Todo | undefined>(fetchTodo);
    const todoQueries = defineQueries("todos", { detail: fn });

    const forget = defineMutation({
      fn: (id: number) => {
        return id;
      },
      invalidates: [],
      updates: ({ data, set }) => {
        set(todoQueries.detail(data), undefined);
      },
    });

    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    observe(client, todoQueries.detail(1));

    await expect(client.mutate(forget, { input: 1 })).resolves.toStrictEqual({
      success: true,
      data: 1,
    });
    expect(fn).not.toHaveBeenCalled();
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
  });

  it("keeps unchanged parts of refetched data as the same objects", async () => {
    let titles = ["Do Laundry", "Buy Milk"];

    const todoQueries = defineQueries("todos", {
      list: () => {
        return titles.map((title, index) => {
          return todo(index + 1, title);
        });
      },
    });

    const client = createTestClient();
    const first = await client.query(todoQueries.list());

    await expect(client.query(todoQueries.list())).resolves.toBe(first);

    titles = ["Do Laundry", "Walk the Dog"];
    const second = await client.query(todoQueries.list());

    expect(second).not.toBe(first);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toStrictEqual(todo(2, "Walk the Dog"));
  });
});

describe("gcTime", () => {
  afterEach(restoreGlobals);

  it("removes an unshown entry after 5 minutes in a browser by default", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const todoQueries = defineQueries("todos", { detail: fetchTodo });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));

    vi.advanceTimersByTime(5 * 60 * 1000 - 1);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
    vi.advanceTimersByTime(1);
    expect(client.get(todoQueries.detail(1))).toBeUndefined();
  });

  it("uses the definition gcTime in a browser, never below 1 second", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: 0 } });
    const client = createTestClient({ queries: { gcTime: Infinity } });
    client.set(todoQueries.detail(1), todo(1));

    vi.advanceTimersByTime(999);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
    vi.advanceTimersByTime(1);
    expect(client.get(todoQueries.detail(1))).toBeUndefined();
  });

  it("removes an entry whose gcTime exceeds the timer limit at the limit", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const thirtyDays = 30 * 24 * 60 * 60 * 1000;
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: thirtyDays } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));

    vi.advanceTimersByTime(2 ** 31 - 2);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
    vi.advanceTimersByTime(1);
    expect(client.get(todoQueries.detail(1))).toBeUndefined();
  });

  it("keeps a shown entry and starts counting when it is no longer shown", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: 1000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    const { unobserve } = observe(client, todoQueries.detail(1));

    vi.advanceTimersByTime(60 * 1000);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
    unobserve();
    vi.advanceTimersByTime(1000);
    expect(client.get(todoQueries.detail(1))).toBeUndefined();
  });

  it("never removes an entry within gcTime of writing it", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: 1000 } });
    const client = createTestClient();

    client.set(todoQueries.detail(1), todo(1));
    vi.advanceTimersByTime(500);
    client.set(todoQueries.detail(1), todo(1, "second"));
    vi.advanceTimersByTime(700);
    client.set(todoQueries.detail(1), todo(1, "third"));
    vi.advanceTimersByTime(300);

    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1, "third"));
  });

  it("keeps an entry written after clear for its full gcTime", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: 1000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    vi.advanceTimersByTime(500);

    client.clear();
    client.set(todoQueries.detail(1), todo(1, "after clear"));
    vi.advanceTimersByTime(999);

    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1, "after clear"));
  });

  it("keeps a shown entry that is written while it is shown", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: 1000 } });
    const client = createTestClient();
    const { unobserve } = observe(client, todoQueries.detail(1));

    client.set(todoQueries.detail(1), todo(1));
    vi.advanceTimersByTime(60 * 1000);

    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
    unobserve();
  });

  it("keeps an unshown entry whose refetch outlasts gcTime, with the result", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: { fn, gcTime: 1000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    vi.advanceTimersByTime(500);

    const refetch = client.query(todoQueries.detail(1));
    vi.advanceTimersByTime(1000);
    calls[0]?.resolve(todo(1, "refetched"));
    await refetch;

    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1, "refetched"));
  });

  it("keeps an entry that stops being shown while it is fetched, with the result", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: { fn, gcTime: 1000 } });
    const client = createTestClient();
    const { unobserve } = observe(client, todoQueries.detail(1));

    const fetched = client.query(todoQueries.detail(1));
    unobserve();
    vi.advanceTimersByTime(1000);
    calls[0]?.resolve(todo(1));
    await fetched;

    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
  });

  it("removes an unshown entry with data after its refetch fails", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: { fn, gcTime: 1000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));

    const refetch = client.query(todoQueries.detail(1));
    calls[0]?.reject(new Error("500 Internal Server Error"));
    await expect(refetch).rejects.toThrow(Error);
    vi.advanceTimersByTime(60 * 1000);

    expect(client.get(todoQueries.detail(1))).toBeUndefined();
  });

  it("counts gcTime again from data the server sends for a cached entry", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: 1000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    vi.advanceTimersByTime(600);

    hydrate(client, [
      { key: todoQueries.detail(1)[ENTRY].key, data: todo(1, "sent"), updatedAt: Date.now() },
    ]);
    vi.advanceTimersByTime(999);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1, "sent"));
    vi.advanceTimersByTime(1);
    expect(client.get(todoQueries.detail(1))).toBeUndefined();
  });

  it("removes data from the server that is never read, the client gcTime after it arrives", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: 1000 } });
    const client = createTestClient({ queries: { gcTime: 5000 } });
    const { key } = todoQueries.detail(1)[ENTRY];

    hydrate(client, [{ key, data: todo(1), updatedAt: Date.now() }]);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
    vi.advanceTimersByTime(2000);
    hydrate(client, [{ key, data: todo(1, "sent again"), updatedAt: Date.now() }]);
    vi.advanceTimersByTime(4999);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1, "sent again"));
  });

  it("ignores the definition gcTime on the server and keeps entries by default", () => {
    vi.useFakeTimers();
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: 1000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));

    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the client gcTime on the server, never below 1 second", () => {
    vi.useFakeTimers();
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: 60 * 1000 } });
    const client = createTestClient({ queries: { gcTime: 0 } });
    client.set(todoQueries.detail(1), todo(1));

    vi.advanceTimersByTime(999);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
    vi.advanceTimersByTime(1);
    expect(client.get(todoQueries.detail(1))).toBeUndefined();
  });
});

describe("notifications", () => {
  afterEach(restoreGlobals);

  it("are urgent only for a fetch starting and for clear, batched in a microtask", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    const { notifications } = observe(client, todoQueries.detail(1));

    const waiter = client.query(todoQueries.detail(1));
    expect(notifications).toStrictEqual([]);
    await Promise.resolve();
    expect(notifications).toStrictEqual([{ data: undefined, fetching: true, urgent: true }]);

    calls[0]?.resolve(todo(1));
    await waiter;
    client.set(todoQueries.detail(1), todo(1, "first"));
    client.set(todoQueries.detail(1), todo(1, "second"));
    await Promise.resolve();
    client.clear();
    await Promise.resolve();

    expect(notifications).toStrictEqual([
      { data: undefined, fetching: true, urgent: true },
      { data: todo(1), fetching: false, urgent: false },
      { data: todo(1, "second"), fetching: false, urgent: false },
      { data: undefined, fetching: false, urgent: true },
    ]);
  });

  it("are not urgent for data the server sends for a shown entry", async () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    await Promise.resolve();
    const { notifications } = observe(client, todoQueries.detail(1));

    hydrate(client, [
      { key: todoQueries.detail(1)[ENTRY].key, data: todo(1, "sent"), updatedAt: Date.now() + 1 },
    ]);
    await Promise.resolve();

    expect(notifications).toStrictEqual([
      { data: todo(1, "sent"), fetching: false, urgent: false },
    ]);
  });

  it("records the data time and the failure time for the 1-second rule", async () => {
    vi.useFakeTimers({ now: 1000 });

    const todoQueries = defineQueries("todos", {
      detail: (id: number) => {
        if (id === 2) {
          throw new Error("404 Not Found");
        }

        return todo(id);
      },
    });

    const client = createTestClient();

    await client.query(todoQueries.detail(1));
    vi.advanceTimersByTime(500);
    await client.query(todoQueries.detail(2)).catch(() => {});
    vi.advanceTimersByTime(500);
    client.set(todoQueries.detail(3), todo(3));

    const { read } = client[INTERNAL];
    expect(read(todoQueries.detail(1)).settled).toStrictEqual({
      kind: "data",
      data: todo(1),
      at: 1000,
    });
    expect(read(todoQueries.detail(2)).settled).toMatchObject({ kind: "failed", at: 1500 });
    expect(read(todoQueries.detail(3)).settled).toMatchObject({ kind: "data", at: 2000 });
  });

  it("reads an entry with no data as empty, whether or not the cache holds it", () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });
    const client = createTestClient();
    const empty = { settled: { kind: "empty" }, invalidated: false, fetch: null };

    expect(client[INTERNAL].read(todoQueries.detail(1))).toStrictEqual(empty);
    observe(client, todoQueries.detail(1));
    expect(client[INTERNAL].read(todoQueries.detail(1))).toStrictEqual(empty);
  });

  it("clear drops unshown entries from the cache and keeps shown ones", () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    client.set(todoQueries.detail(2), todo(2));
    observe(client, todoQueries.detail(1));

    client.clear();

    expect([...client[INTERNAL].records.keys()]).toStrictEqual([todoQueries.detail(1)[ENTRY].key]);
  });

  it("keeps a shown entry empty and not invalidated after clear so it can fetch again", async () => {
    const fn = vi.fn<typeof fetchTodo>(fetchTodo);
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    await client.query(todoQueries.detail(1));
    observe(client, todoQueries.detail(1));

    client.clear();

    expect(client[INTERNAL].read(todoQueries.detail(1))).toStrictEqual({
      settled: { kind: "empty" },
      invalidated: false,
      fetch: null,
    });
    client[INTERNAL].fetch(todoQueries.detail(1));
    await client[INTERNAL].read(todoQueries.detail(1)).fetch;
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
  });
});

describe("refetching stale shown entries", () => {
  it("fetches a shown entry with no data once, even when asked again while it runs", () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    observe(client, todoQueries.detail(1));

    client[INTERNAL].refetchStale();
    client[INTERNAL].refetchStale();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal.aborted).toBeFalsy();
  });

  it("leaves fresh data from the server alone", () => {
    const fn = vi.fn<typeof fetchTodo>(fetchTodo);
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();

    hydrate(client, [
      { key: todoQueries.detail(1)[ENTRY].key, data: todo(1), updatedAt: Date.now() },
    ]);
    client[INTERNAL].observe(todoQueries.detail(1), {
      deliver: vi.fn<() => void>(),
      receive: vi.fn<() => void>(),
      staleTime: () => {
        return Infinity;
      },
    });
    client[INTERNAL].refetchStale();

    expect(fn).not.toHaveBeenCalled();
  });
});

describe("optimistic updaters", () => {
  it("reach an entry shown while the mutation waits for its refetch", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });

    const rename = defineMutation({
      fn: (title: string) => {
        return title;
      },
      invalidates: [todoQueries],
    });

    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    observe(client, todoQueries.detail(1));

    const renamed = rename[INTERNAL](client, {
      input: "Buy Milk",
      optimistic: ({ set }) => {
        set(todoQueries.detail(1), todo(1, "Buy Milk"));
      },
    });

    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });

    const receive = vi.fn<() => void>();
    client[INTERNAL].observe(todoQueries.detail(1), {
      deliver: vi.fn<() => void>(),
      receive,
      staleTime: () => {
        return 0;
      },
    });

    expect(receive).toHaveBeenCalledOnce();
    calls[0]?.resolve(todo(1, "Buy Milk"));
    await renamed;
  });
});

describe(createQueryClient, () => {
  it("stores the refetch flags for the React layer, true by default", () => {
    expect(createTestClient()[INTERNAL]).toMatchObject({
      staleTime: 0,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
    });
    expect(
      createTestClient({
        queries: { staleTime: 60 * 1000, refetchOnWindowFocus: false, refetchOnReconnect: false },
      })[INTERNAL]
    ).toMatchObject({
      staleTime: 60 * 1000,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    });
  });
});
