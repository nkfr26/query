import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ENTRY, INTERNAL } from "../../src/core/types.ts";
import { defineQueries } from "../../src/index.ts";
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
    reject: (error: unknown) => void;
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
  return client[INTERNAL].observe_(entry, {
    onQueryUpdate_: vi.fn<() => void>(),
    receive_: vi.fn<() => void>(),
    staleTime_: () => {
      return 0;
    },
  });
}

describe("client.query edge cases outside oracle limits", () => {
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

  it("rejects with what fn threw even when onError starts another fetch of the entry", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const entry = todoQueries.detail(1);
    const thrown = { code: 503 };

    const client = createTestClient({
      queries: {
        onError: () => {
          client.query(entry).catch(() => {});
        },
      },
    });

    const queried = client.query(entry);
    calls[0]?.reject(thrown);

    await expect(queried).rejects.toBe(thrown);
    calls[1]?.resolve(todo(1));
    client.clear();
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

  it("gives a waiting query the data left when remove aborts after a failed refetch", async () => {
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

  it("rejects a waiting query with the exact signal reason when remove deletes an entry with or without data", async () => {
    const { fn, calls } = controlledFetches<Todo>();
    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    const withData = client.query(todoQueries.detail(1));

    client.remove(todoQueries.detail(1));
    await expect(withData).rejects.toBe(calls[0]?.signal.reason);
    expect(client.get(todoQueries.detail(1))).toBeUndefined();

    observe(client, todoQueries.detail(2));
    const failed = client.query(todoQueries.detail(2));
    calls[1]?.reject(new Error("404 Not Found"));
    await expect(failed).rejects.toThrow("404 Not Found");
    const afterFailure = client.query(todoQueries.detail(2));
    client.remove(todoQueries.detail(2));

    await expect(afterFailure).rejects.toBe(calls[2]?.signal.reason);
    expect(calls[2]?.signal.reason).toHaveProperty("name", "AbortError");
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

  it("drops a removed entry as soon as it is no longer shown, unless it is shown again at once", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const todoQueries = defineQueries("todos", { detail: { fn: fetchTodo, gcTime: 1000 } });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo(1));
    const first = observe(client, todoQueries.detail(1));
    const second = observe(client, todoQueries.detail(1));
    client.remove(todoQueries.detail(1));

    first();
    vi.advanceTimersByTime(0);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));

    second();
    const again = observe(client, todoQueries.detail(1));
    vi.advanceTimersByTime(0);
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));

    again();
    vi.advanceTimersByTime(0);
    expect(client.get(todoQueries.detail(1))).toBeUndefined();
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
});
