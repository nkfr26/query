import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

import { observeFetching } from "../../src/core/fetching.ts";
import { refetchStale } from "../../src/core/focus.ts";
import { hydrate } from "../../src/core/hydration.ts";
import { SETTLED_DATA, SETTLED_EMPTY } from "../../src/core/query.ts";
import { ENTRY, INTERNAL } from "../../src/core/types.ts";
import { defineMutation, defineQueries } from "../../src/index.ts";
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

  const unobserve = client[INTERNAL].observe_(entry, {
    onQueryUpdate_: ({ settled_, fetch_ }, urgent) => {
      notifications.push({
        data: settled_.kind_ === SETTLED_DATA ? settled_.data_ : undefined,
        fetching: fetch_ !== null,
        urgent,
      });
    },
    receive_: vi.fn<() => void>(),
    staleTime_: () => {
      return 0;
    },
  });

  return { notifications, unobserve };
}

describe("client.query", () => {
  afterEach(restoreGlobals);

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

  it("rejects unknown options on the entry it is given", () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });

    const query = async () => {
      await createTestClient().query({
        ...todoQueries.detail(1),
        // @ts-expect-error unknown options are not part of a query entry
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
      // @ts-expect-error remove takes an entry, not a definition
      client.remove(todoQueries.detail);
      // @ts-expect-error remove takes an entry, not a namespace
      client.remove(todoQueries);
    };

    expectTypeOf(misuse).toBeFunction();
  });
});

describe("queries.onError", () => {
  afterEach(restoreGlobals);

  it("reports an error that onError throws, and still settles the fetch as failed", async () => {
    const reported = vi.fn<typeof globalThis.reportError>();
    vi.stubGlobal("reportError", reported);
    const bug = new TypeError("toast.error is not a function");
    const error = new Error("500 Internal Server Error");

    const todoQueries = defineQueries("todos", {
      detail: (): Todo => {
        throw error;
      },
    });

    const client = createTestClient({
      queries: {
        onError: () => {
          throw bug;
        },
      },
    });

    await expect(client.query(todoQueries.detail(1))).rejects.toBe(error);
    expect(reported).toHaveBeenCalledExactlyOnceWith(bug);
  });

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
  it("invalidate aborts, refetches, and gives waiters the new result, even when the old fetch ends first", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();

    const waiter = client.query(todoQueries.detail(1));
    const invalidated = client.invalidate(todoQueries.detail(1));

    expect(calls[0]?.signal.aborted).toBeTruthy();
    expect(fn).toHaveBeenCalledTimes(2);

    calls[0]?.resolve(todo(1, "old"));
    await sleep(0);
    calls[1]?.resolve(todo(1, "new"));

    await expect(waiter).resolves.toStrictEqual(todo(1, "new"));
    await invalidated;
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1, "new"));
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

  it("clear aborts, rejects waiters with or without data, and keeps earlier fetches out of the cache", async () => {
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
    client.set(todoQueries.detail(2), todo(2));
    const refetch = client.query(todoQueries.detail(2));
    client.clear();

    expect(calls[0]?.signal.aborted).toBeTruthy();
    await expect(detail).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
    await expect(list).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
    await expect(refetch).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));

    calls[0]?.resolve(todo(1, "before clear"));
    listResponse.resolve([todo(1, "before clear")]);
    await vi.waitFor(() => {
      expect(listDone).toBeTruthy();
    });

    expect([client.get(todoQueries.detail(1)), client.get(todoQueries.list())]).toStrictEqual([
      undefined,
      undefined,
    ]);
  });

  it("rejects a query that waits across clear even when the shown entry is written right after", async () => {
    const { fn } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    observe(client, todoQueries.detail(1));

    const detail = client.query(todoQueries.detail(1));
    client.clear();
    client.set(todoQueries.detail(1), todo(1, "after clear"));

    await expect(detail).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1, "after clear"));
  });

  it("rejects a query when remove deletes the entry after the fetch settles but before the caller resumes", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    const entry = todoQueries.detail(1);

    const detail = client.query(entry);
    calls[0]?.resolve(todo(1, "settled"));

    const { promise: removed, resolve: markRemoved } = Promise.withResolvers<undefined>();

    const removeOnceCached = () => {
      if (client.get(entry) !== undefined) {
        client.remove(entry);
        markRemoved(undefined);

        return;
      }

      queueMicrotask(removeOnceCached);
    };

    queueMicrotask(removeOnceCached);
    await removed;

    await expect(detail).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
    expect(client.get(entry)).toBeUndefined();
  });
});

describe("client.invalidate", () => {
  afterEach(restoreGlobals);

  it("invalidates an entry whose predicate throws, reports the error, and still resolves", async () => {
    const reported = vi.fn<typeof globalThis.reportError>();
    vi.stubGlobal("reportError", reported);
    const bug = new TypeError("input.status is undefined");

    const fn = vi.fn<(filters: string) => Todo[]>(() => {
      return [];
    });

    const todoQueries = defineQueries("todos", { list: fn });
    const client = createTestClient();

    for (const filters of ["all", "done", "open"]) {
      client.set(todoQueries.list(filters), []);
      observe(client, todoQueries.list(filters));
    }

    await expect(
      client.invalidate(todoQueries.list, {
        predicate: ({ input }) => {
          if (input === "done") {
            throw bug;
          }

          return input === "open";
        },
      })
    ).resolves.toBeUndefined();

    expect(
      fn.mock.calls.map(([filters]) => {
        return filters;
      })
    ).toStrictEqual(["done", "open"]);
    expect(reported).toHaveBeenCalledExactlyOnceWith(bug);
  });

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

describe("client.remove", () => {
  afterEach(restoreGlobals);

  it("deletes an entry nobody shows at once, received data included, so the next query fetches", async () => {
    const fn = vi.fn<typeof fetchTodo>(fetchTodo);
    const todoQueries = defineQueries("todos", { detail: { fn, staleTime: Infinity } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1, "cached"));
    hydrate(client, [
      { key: todoQueries.detail(2)[ENTRY].queryHash_, data: todo(2), at: Date.now() },
    ]);

    client.remove(todoQueries.detail(1));
    client.remove(todoQueries.detail(2));
    client.remove(todoQueries.detail(3));

    expect(client.get(todoQueries.detail(1))).toBeUndefined();
    expect(client.get(todoQueries.detail(2))).toBeUndefined();
    await expect(client.query(todoQueries.detail(1))).resolves.toStrictEqual(todo(1));
    expect(fn).toHaveBeenCalledOnce();
  });

  it("keeps a shown entry's data, ends its fetch, and starts no fetch for it", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    const { notifications } = observe(client, todoQueries.detail(1));
    const waiter = client.query(todoQueries.detail(1));

    client.remove(todoQueries.detail(1));

    expect(calls[0]?.signal.aborted).toBeTruthy();
    await expect(waiter).resolves.toStrictEqual(todo(1));
    expect(notifications.at(-1)).toMatchObject({ data: todo(1), fetching: false });

    calls[0]?.resolve(todo(1, "deleted"));
    await client.invalidate();
    refetchStale(client[INTERNAL]);

    await expect(client.query(todoQueries.detail(1))).resolves.toStrictEqual(todo(1));
    expect(fn).toHaveBeenCalledOnce();
  });

  it("starts no fetch for a shown entry that was invalidated before it was shown", () => {
    const fn = vi.fn<typeof fetchTodo>(fetchTodo);
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    void client.invalidate(todoQueries.detail(1));
    observe(client, todoQueries.detail(1));

    client.remove(todoQueries.detail(1));
    refetchStale(client[INTERNAL]);

    expect(fn).not.toHaveBeenCalled();
  });

  it("gives a waiting query the data left, even after a failed refetch", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    observe(client, todoQueries.detail(1));
    const failed = client.query(todoQueries.detail(1));
    calls[0]?.reject(new Error("500 Internal Server Error"));
    await expect(failed).rejects.toThrow("500 Internal Server Error");

    const waiter = client.query(todoQueries.detail(1));
    client.remove(todoQueries.detail(1));

    await expect(waiter).resolves.toStrictEqual(todo(1));
  });

  it("rejects a waiting query with the reason of the aborted fetch when it deletes the entry with its data", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    const waiter = client.query(todoQueries.detail(1));

    client.remove(todoQueries.detail(1));

    await expect(waiter).rejects.toBe(calls[0]?.signal.reason);
    expect(client.get(todoQueries.detail(1))).toBeUndefined();
  });

  it("rejects a waiting query with the reason of the aborted fetch when there is no data", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    observe(client, todoQueries.detail(2));

    const first = client.query(todoQueries.detail(1));
    client.remove(todoQueries.detail(1));

    await expect(first).rejects.toBe(calls[0]?.signal.reason);

    const failed = client.query(todoQueries.detail(2));
    calls[1]?.reject(new Error("404 Not Found"));
    await expect(failed).rejects.toThrow("404 Not Found");
    const second = client.query(todoQueries.detail(2));
    client.remove(todoQueries.detail(2));

    await expect(second).rejects.toBe(calls[2]?.signal.reason);
    expect(calls[2]?.signal.reason).toHaveProperty("name", "AbortError");
  });

  it("is undone by set, after which invalidate refetches the entry", async () => {
    const fn = vi.fn<typeof fetchTodo>(fetchTodo);
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    observe(client, todoQueries.detail(1));
    client.remove(todoQueries.detail(1));

    client.set(todoQueries.detail(1), todo(1, "created again"));
    await client.invalidate();

    expect(fn).toHaveBeenCalledOnce();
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

  it("keeps an entry whose fetch outlasts gcTime, unshown or no longer shown, with the result", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: { fn, gcTime: 1000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    vi.advanceTimersByTime(500);

    const refetch = client.query(todoQueries.detail(1));
    const { unobserve } = observe(client, todoQueries.detail(2));
    const fetched = client.query(todoQueries.detail(2));
    unobserve();
    vi.advanceTimersByTime(1000);
    calls[0]?.resolve(todo(1, "refetched"));
    calls[1]?.resolve(todo(2));
    await Promise.all([refetch, fetched]);

    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1, "refetched"));
    expect(client.get(todoQueries.detail(2))).toStrictEqual(todo(2));
  });

  it("drops a removed entry as soon as it is no longer shown, unless it is shown again at once", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: 1000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    const first = observe(client, todoQueries.detail(1));
    const second = observe(client, todoQueries.detail(1));
    client.remove(todoQueries.detail(1));

    first.unobserve();
    vi.advanceTimersByTime(0);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));

    second.unobserve();
    const again = observe(client, todoQueries.detail(1));
    vi.advanceTimersByTime(0);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));

    again.unobserve();
    vi.advanceTimersByTime(0);
    expect(client.get(todoQueries.detail(1))).toBeUndefined();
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
      { key: todoQueries.detail(1)[ENTRY].queryHash_, data: todo(1, "sent"), at: Date.now() },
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
    const { queryHash_: key } = todoQueries.detail(1)[ENTRY];

    hydrate(client, [{ key, data: todo(1), at: Date.now() }]);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
    vi.advanceTimersByTime(2000);
    hydrate(client, [{ key, data: todo(1, "sent again"), at: Date.now() }]);
    vi.advanceTimersByTime(4999);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1, "sent again"));
  });
});

describe("notifications", () => {
  afterEach(restoreGlobals);

  it("are not urgent for data the server sends for a shown entry", async () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    await Promise.resolve();
    const { notifications } = observe(client, todoQueries.detail(1));

    hydrate(client, [
      { key: todoQueries.detail(1)[ENTRY].queryHash_, data: todo(1, "sent"), at: Date.now() + 1 },
    ]);
    await Promise.resolve();

    expect(notifications).toStrictEqual([
      { data: todo(1, "sent"), fetching: false, urgent: false },
    ]);
  });

  it("reads an entry with no data as empty, whether or not the cache holds it", () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });
    const client = createTestClient();
    const empty = { settled_: { kind_: SETTLED_EMPTY }, isInvalidated_: false, fetch_: null };

    expect(client[INTERNAL].read_(todoQueries.detail(1))).toStrictEqual(empty);
    observe(client, todoQueries.detail(1));
    expect(client[INTERNAL].read_(todoQueries.detail(1))).toStrictEqual(empty);
  });

  it("clear drops unshown entries from the cache and keeps shown ones", () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    client.set(todoQueries.detail(2), todo(2));
    observe(client, todoQueries.detail(1));

    client.clear();

    expect([...client[INTERNAL].queries_.keys()]).toStrictEqual([
      todoQueries.detail(1)[ENTRY].queryHash_,
    ]);
  });

  it("keeps a shown entry empty and not invalidated after clear so it can fetch again", async () => {
    const fn = vi.fn<typeof fetchTodo>(fetchTodo);
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    await client.query(todoQueries.detail(1));
    observe(client, todoQueries.detail(1));

    client.clear();

    expect(client[INTERNAL].read_(todoQueries.detail(1))).toStrictEqual({
      settled_: { kind_: SETTLED_EMPTY },
      isInvalidated_: false,
      fetch_: null,
    });
    client[INTERNAL].fetch_(todoQueries.detail(1));
    await client[INTERNAL].read_(todoQueries.detail(1)).fetch_;
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
  });
});

describe("refetching stale shown entries", () => {
  it("fetches a shown entry with no data once, even when asked again while it runs", () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    observe(client, todoQueries.detail(1));

    refetchStale(client[INTERNAL]);
    refetchStale(client[INTERNAL]);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal.aborted).toBeFalsy();
  });

  it("leaves fresh data from the server alone", () => {
    const fn = vi.fn<typeof fetchTodo>(fetchTodo);
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();

    hydrate(client, [
      { key: todoQueries.detail(1)[ENTRY].queryHash_, data: todo(1), at: Date.now() },
    ]);
    client[INTERNAL].observe_(todoQueries.detail(1), {
      onQueryUpdate_: vi.fn<() => void>(),
      receive_: vi.fn<() => void>(),
      staleTime_: () => {
        return Infinity;
      },
    });
    refetchStale(client[INTERNAL]);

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
    client[INTERNAL].observe_(todoQueries.detail(1), {
      onQueryUpdate_: vi.fn<() => void>(),
      receive_: receive,
      staleTime_: () => {
        return 0;
      },
    });

    expect(receive).toHaveBeenCalledOnce();
    calls[0]?.resolve(todo(1, "Buy Milk"));
    await renamed;
  });
});

describe("data notification channel", () => {
  it("skips data notification when set or hydrate writes structurally equal data, and notifies on change", async () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });
    const client = createTestClient();
    const entry = todoQueries.detail(1);
    const { queryHash_: key } = entry[ENTRY];

    client.set(entry, todo(1, "Buy milk"));
    await Promise.resolve();
    const deliver = vi.fn<() => void>();
    client[INTERNAL].observe_(entry, {
      onQueryUpdate_: deliver,
      receive_: vi.fn<() => void>(),
      staleTime_: () => {
        return 0;
      },
    });

    client.set(entry, todo(1, "Buy milk"));
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled();

    hydrate(client, [{ key, data: todo(1, "Buy milk"), at: Date.now() + 1000 }]);
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled();

    hydrate(client, [{ key, data: todo(1, "Buy oat milk"), at: Date.now() + 2000 }]);
    await Promise.resolve();
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("notifies data observers when a fetch without data fails, but not when a refetch with data fails", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    const entry = todoQueries.detail(1);
    const deliver = vi.fn<(snapshot: unknown, urgent: boolean) => void>();

    client[INTERNAL].observe_(entry, {
      onQueryUpdate_: deliver,
      receive_: vi.fn<() => void>(),
      staleTime_: () => {
        return 0;
      },
    });

    const first = client.query(entry);
    calls[0]?.reject(new Error("initial failure"));
    await expect(first).rejects.toThrow("initial failure");
    await Promise.resolve();
    expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.anything(), false);

    client.set(entry, todo(1, "Recovered"));
    await Promise.resolve();

    const refetch = client.query(entry);
    calls[1]?.reject(new Error("refetch failure"));
    await expect(refetch).rejects.toThrow("refetch failure");
    await Promise.resolve();
    expect(
      deliver.mock.calls.map(([, urgent]) => {
        return urgent;
      })
    ).toStrictEqual([false, false]);
  });
});

describe("fetching notification channel", () => {
  it("stops notifying a fetching observer after unsubscribe, including a pending batched notification", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    const entry = todoQueries.detail(1);
    const deliver1 = vi.fn<(fetching: boolean, urgent: boolean) => void>();
    const deliver2 = vi.fn<(fetching: boolean, urgent: boolean) => void>();

    const unobserve1 = observeFetching(client, {
      scope_: entry,
      value_: false,
      clears_: client[INTERNAL].clears_(),
      onQueryUpdate_: deliver1,
    });

    const unobserve2 = observeFetching(client, {
      scope_: entry,
      value_: false,
      clears_: client[INTERNAL].clears_(),
      onQueryUpdate_: deliver2,
    });

    const first = client.query(entry);
    unobserve1();
    await Promise.resolve();

    expect(deliver1).not.toHaveBeenCalled();
    expect(deliver2).toHaveBeenCalledExactlyOnceWith(true, true);

    calls[0]?.resolve(todo(1));
    await first;
    await Promise.resolve();

    expect(deliver2).toHaveBeenCalledTimes(2);
    expect(deliver2).toHaveBeenLastCalledWith(false, false);

    unobserve2();
    const second = client.query(entry);
    await Promise.resolve();
    expect(deliver2).toHaveBeenCalledTimes(2);

    calls[1]?.resolve(todo(1, "Updated"));
    await second;
  });

  it("does not notify fetching observers when set or remove touches an entry that is not fetching", async () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });
    const client = createTestClient();
    const entry = todoQueries.detail(1);
    const deliver = vi.fn<(fetching: boolean, urgent: boolean) => void>();

    observeFetching(client, {
      scope_: entry,
      value_: false,
      clears_: client[INTERNAL].clears_(),
      onQueryUpdate_: deliver,
    });

    client.set(entry, todo(1, "Idle"));
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled();

    client.remove(entry);
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("skips duplicate notifications when scope fetching stays true, and delivers an urgent false after a non-urgent false", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    const first = todoQueries.detail(1);
    const second = todoQueries.detail(2);
    const deliver = vi.fn<(fetching: boolean, urgent: boolean) => void>();

    const firstFetch = client.query(first);
    observeFetching(client, {
      scope_: todoQueries.detail,
      value_: true,
      clears_: client[INTERNAL].clears_(),
      onQueryUpdate_: deliver,
    });

    const secondFetch = client.query(second);
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled();

    calls[0]?.resolve(todo(1));
    await firstFetch;
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled();

    calls[1]?.resolve(todo(2));
    await secondFetch;
    await Promise.resolve();
    expect(deliver).toHaveBeenCalledExactlyOnceWith(false, false);

    const thirdFetch = client.query(first);
    client.set(first, todo(1, "Cancelled"));
    await thirdFetch;
    await Promise.resolve();

    const fourthFetch = client.query(first);
    client.clear();
    await fourthFetch.catch(() => {});
    await Promise.resolve();
    expect(deliver.mock.calls).toStrictEqual([
      [false, false],
      [false, true],
    ]);

    const fifthFetch = client.query(first);
    client.clear();
    await fifthFetch.catch(() => {});
    await Promise.resolve();
    expect(deliver).toHaveBeenCalledTimes(2);
  });
});
