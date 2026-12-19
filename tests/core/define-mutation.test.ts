import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

import { toAppError } from "../../examples/todos/errors.ts";
import type { AppError } from "../../examples/todos/errors.ts";
import { INTERNAL } from "../../src/core/types.ts";
import { createQueryClient, defineMutation, defineQueries } from "../../src/index.ts";
import type {
  MutationDefinition,
  MutationError,
  MutationResult,
  QueryClient,
  QueryEntry,
  QueryScope,
} from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

interface Todo {
  id: number;
  title: string;
  done: boolean;
}

function todo(id: number, title = "Do Laundry"): Todo {
  return { id, title, done: false };
}

function show(client: QueryClient, entry: QueryEntry) {
  client[INTERNAL].observe_(entry, {
    onQueryUpdate_: vi.fn<() => void>(),
    receive_: vi.fn<() => void>(),
    staleTime_: () => {
      return 0;
    },
  });
}

function fetchedQueries() {
  const list = vi.fn<(filters: string) => Todo[]>(() => {
    return [todo(1)];
  });

  const detail = vi.fn<(id: number) => Todo>((id) => {
    return todo(id);
  });

  const labels = vi.fn<() => string[]>(() => {
    return ["home"];
  });

  return {
    fns: { list, detail, labels },
    todoQueries: defineQueries("todos", { list, detail }),
    labelQueries: defineQueries("labels", { list: { fn: labels, staleTime: Infinity } }),
  };
}

function clearCalls(...fns: { mockClear: () => void }[]) {
  for (const fn of fns) {
    fn.mockClear();
  }
}

function slowQueries() {
  const calls: { readonly name: string; readonly call: PromiseWithResolvers<string> }[] = [];

  const fetchName = (name: string) => {
    return async (_id: number) => {
      const call = Promise.withResolvers<string>();
      calls.push({ name, call });

      return await call.promise;
    };
  };

  const todoQueries = defineQueries("todos", {
    list: fetchName("list"),
    detail: fetchName("detail"),
  });

  const labelQueries = defineQueries("labels", {
    list: { fn: fetchName("labels"), staleTime: Infinity },
  });

  const names = () => {
    return calls.map(({ name }) => {
      return name;
    });
  };

  const settle = (name: string, value: string) => {
    for (const fetch of calls) {
      if (fetch.name === name) {
        fetch.call.resolve(value);
      }
    }
  };

  return { todoQueries, labelQueries, names, settle };
}

function showAll(client: QueryClient, ...entries: QueryEntry<string, number>[]) {
  for (const entry of entries) {
    client.set(entry, "before");
    show(client, entry);
  }
}

describe("client.mutate", () => {
  it("resolves with the data of fn only after the refetch of a shown entry settles", async () => {
    const refetch = Promise.withResolvers<Todo[]>();
    let first = true;

    const todoQueries = defineQueries("todos", {
      list: async (_filters: string) => {
        if (first) {
          first = false;

          return [];
        }

        return await refetch.promise;
      },
    });

    const addTodo = defineMutation((newTodo: { title: string }) => {
      return { id: 1, ...newTodo, done: false };
    });

    const client = createTestClient();
    await client.query(todoQueries.list("all"));
    show(client, todoQueries.list("all"));
    const ended = vi.fn<() => void>();
    const result = client.mutate(addTodo, { input: { title: "Do Laundry" } }).finally(ended);
    await sleep(20);

    expect(ended).not.toHaveBeenCalled();

    refetch.resolve([todo(1)]);

    await expect(result).resolves.toStrictEqual({ success: true, data: todo(1) });
    expect(client.get(todoQueries.list("all"))).toStrictEqual([todo(1)]);
  });

  it("invalidates every entry by default, except those of staleTime Infinity definitions", async () => {
    const { fns, todoQueries, labelQueries } = fetchedQueries();

    const clearCompletedTodos = defineMutation(() => {
      return null;
    });

    const client = createTestClient();
    await client.query(todoQueries.list("all"));
    await client.query(todoQueries.detail(1));
    await client.query(labelQueries.list());
    show(client, todoQueries.list("all"));
    show(client, labelQueries.list());
    clearCalls(fns.list, fns.detail, fns.labels);

    await client.mutate(clearCompletedTodos);

    expect(fns.list).toHaveBeenCalledOnce();
    expect(fns.detail).not.toHaveBeenCalled();
    expect(fns.labels).not.toHaveBeenCalled();

    await client.query(todoQueries.detail(1));
    await client.query({ ...labelQueries.list(), staleTime: 0 });

    expect(fns.detail).toHaveBeenCalledOnce();
    expect(fns.labels).toHaveBeenCalledOnce();
  });

  it("invalidates only the scopes invalidates names, staleTime Infinity included", async () => {
    const { fns, todoQueries, labelQueries } = fetchedQueries();

    const addLabel = defineMutation({
      fn: (label: string) => {
        return label;
      },
      invalidates: [labelQueries.list],
    });

    const client = createTestClient();
    await client.query(todoQueries.list("all"));
    await client.query(labelQueries.list());
    show(client, todoQueries.list("all"));
    show(client, labelQueries.list());
    clearCalls(fns.list, fns.labels);

    await client.mutate(addLabel, { input: "work" });

    expect(fns.list).not.toHaveBeenCalled();
    expect(fns.labels).toHaveBeenCalledOnce();
  });

  it("invalidates the scopes that a function of input and data returns", async () => {
    const { fns, todoQueries } = fetchedQueries();

    const deleteTodo = defineMutation({
      fn: (id: number) => {
        return { deleted: id };
      },
      invalidates: ({ input, data }) => {
        return [todoQueries.detail(input), todoQueries.detail(data.deleted + 1)];
      },
    });

    const client = createTestClient();

    await Promise.all(
      [1, 2, 3].map(async (id) => {
        await client.query(todoQueries.detail(id));
        show(client, todoQueries.detail(id));
      })
    );
    await client.query(todoQueries.list("all"));
    show(client, todoQueries.list("all"));
    clearCalls(fns.list, fns.detail);

    await client.mutate(deleteTodo, { input: 1 });

    expect(fns.detail.mock.calls).toStrictEqual([
      [1, expect.anything()],
      [2, expect.anything()],
    ]);
    expect(fns.list).not.toHaveBeenCalled();
  });

  it("invalidates nothing with an empty invalidates", async () => {
    const { fns, todoQueries } = fetchedQueries();

    const saveDraft = defineMutation({
      fn: () => {
        return null;
      },
      invalidates: [],
    });

    const client = createTestClient();
    await client.query(todoQueries.list("all"));
    show(client, todoQueries.list("all"));
    clearCalls(fns.list);

    await client.mutate(saveDraft);

    expect(fns.list).not.toHaveBeenCalled();
    await expect(client.query(todoQueries.list("all"))).resolves.toStrictEqual([todo(1)]);
    expect(fns.list).toHaveBeenCalledOnce();
  });

  it("writes with updates and leaves the entries it wrote out of the invalidate", async () => {
    const { fns, todoQueries } = fetchedQueries();

    const updateTodo = defineMutation({
      fn: (newTodo: Todo) => {
        return newTodo;
      },
      updates: ({ data, set }) => {
        set(todoQueries.detail(data.id), data);
      },
    });

    const client = createTestClient();
    await client.query(todoQueries.detail(1));
    await client.query(todoQueries.detail(2));
    show(client, todoQueries.detail(1));
    show(client, todoQueries.detail(2));
    clearCalls(fns.detail);

    await client.mutate(updateTodo, { input: { ...todo(1), done: true } });

    expect(client.get(todoQueries.detail(1))).toStrictEqual({ ...todo(1), done: true });
    expect(fns.detail.mock.calls).toStrictEqual([[2, expect.anything()]]);
  });

  it("removes with updates and neither refetches nor waits for the entries it removed", async () => {
    const { fns, todoQueries } = fetchedQueries();

    const removeTodo = defineMutation({
      fn: (_id: number) => {
        return null;
      },
      updates: ({ input, remove }) => {
        remove(todoQueries.detail(input));
      },
    });

    const client = createTestClient();
    await client.query(todoQueries.list("all"));
    await client.query(todoQueries.detail(1));
    show(client, todoQueries.list("all"));
    show(client, todoQueries.detail(1));
    clearCalls(fns.list, fns.detail);

    await client.mutate(removeTodo, { input: 1 });

    expect(fns.list).toHaveBeenCalledOnce();
    expect(fns.detail).not.toHaveBeenCalled();
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo(1));
  });

  it("does not refetch a shown entry without data that updates removed", async () => {
    const { todoQueries, names } = slowQueries();

    const removeTodo = defineMutation({
      fn: (_id: number) => {
        return null;
      },
      updates: ({ input, remove }) => {
        remove(todoQueries.detail(input));
      },
    });

    const client = createTestClient();
    show(client, todoQueries.detail(1));
    const fetching = client.query(todoQueries.detail(1));

    await client.mutate(removeTodo, { input: 1 });

    await expect(fetching).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
    expect(names()).toStrictEqual(["detail"]);
  });

  it("aborts a running fetch of an entry that updates writes", async () => {
    const late = Promise.withResolvers<Todo>();

    const todoQueries = defineQueries("todos", {
      detail: async (_id: number) => {
        return await late.promise;
      },
    });

    const updateTodo = defineMutation({
      fn: (newTodo: Todo) => {
        return newTodo;
      },
      updates: ({ data, set }) => {
        set(todoQueries.detail(data.id), data);
      },
    });

    const client = createTestClient();
    const waiting = client.query(todoQueries.detail(1));

    await client.mutate(updateTodo, { input: { ...todo(1), done: true } });
    late.resolve(todo(1));

    await expect(waiting).resolves.toStrictEqual({ ...todo(1), done: true });
    await sleep(0);
    expect(client.get(todoQueries.detail(1))).toStrictEqual({ ...todo(1), done: true });
  });

  it("stays a success when a refetch fails", async () => {
    const onError = vi.fn<() => void>();
    let fail = false;

    const todoQueries = defineQueries("todos", {
      list: (_filters: string) => {
        if (fail) {
          throw new Error("500 Internal Server Error");
        }

        return [todo(1)];
      },
    });

    const addTodo = defineMutation((newTodo: { title: string }) => {
      return { id: 2, ...newTodo, done: false };
    });

    const client = createTestClient({ queries: { onError } });
    await client.query(todoQueries.list("all"));
    show(client, todoQueries.list("all"));
    fail = true;

    await expect(client.mutate(addTodo, { input: { title: "Do Laundry" } })).resolves.toStrictEqual(
      { success: true, data: todo(2) }
    );
    expect(onError).toHaveBeenCalledOnce();
  });
});

describe("awaits", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ends the mutation before a refetch outside awaits settles, whose result still lands", async () => {
    const { todoQueries, names, settle } = slowQueries();

    const updateTodo = defineMutation({
      fn: (id: number) => {
        return id;
      },
      awaits: [todoQueries.detail],
    });

    const client = createTestClient();
    showAll(client, todoQueries.list(1), todoQueries.detail(1));
    const ended = vi.fn<() => void>();
    const result = client.mutate(updateTodo, { input: 1 }).finally(ended);
    await sleep(0);

    expect(names()).toStrictEqual(["list", "detail"]);
    expect(ended).not.toHaveBeenCalled();

    settle("detail", "after");
    await expect(result).resolves.toStrictEqual({ success: true, data: 1 });
    expect(client.get(todoQueries.list(1))).toBe("before");

    settle("list", "after");
    await sleep(0);
    expect(client.get(todoQueries.list(1))).toBe("after");
  });

  it("with an empty list waits only for the entries an optimistic set targets", async () => {
    const { todoQueries, names, settle } = slowQueries();

    const updateTodo = defineMutation({
      fn: (id: number) => {
        return id;
      },
      invalidates: [todoQueries.list],
      awaits: [],
    });

    const client = createTestClient();
    showAll(client, todoQueries.list(1), todoQueries.detail(1));
    const ended = vi.fn<() => void>();

    const result = updateTodo[INTERNAL](client, {
      input: 1,
      optimistic: ({ set }) => {
        set(todoQueries.detail(1), "predicted");
      },
    }).finally(ended);

    await sleep(0);

    expect(names()).toStrictEqual(["list", "detail"]);
    expect(ended).not.toHaveBeenCalled();

    settle("detail", "after");
    await expect(result).resolves.toMatchObject({ success: true });
    await expect(client.mutate(updateTodo, { input: 1 })).resolves.toMatchObject({ success: true });
    settle("list", "after");
  });

  it("neither refetches nor waits for a scope outside invalidates, even staleTime Infinity", async () => {
    const { todoQueries, labelQueries, names, settle } = slowQueries();

    const addLabel = defineMutation({
      fn: (id: number) => {
        return id;
      },
      invalidates: [todoQueries.detail],
      awaits: [todoQueries.list],
    });

    const renameLabel = defineMutation({
      fn: (id: number) => {
        return id;
      },
      awaits: [labelQueries],
    });

    const client = createTestClient();
    showAll(client, todoQueries.list(1), todoQueries.detail(1), labelQueries.list(1));

    await expect(client.mutate(addLabel, { input: 1 })).resolves.toMatchObject({ success: true });
    expect(names()).toStrictEqual(["detail"]);

    await expect(client.mutate(renameLabel, { input: 1 })).resolves.toMatchObject({
      success: true,
    });
    expect(names()).toStrictEqual(["detail", "list", "detail"]);
    settle("list", "after");
    settle("detail", "after");
  });

  it("gives a function the input and the data of fn", async () => {
    const { todoQueries, settle } = slowQueries();

    const awaits = vi.fn<(context: { input: number; data: { id: number } }) => QueryScope[]>(
      ({ data }) => {
        return data.id === 2 ? [todoQueries.list] : [todoQueries.detail];
      }
    );

    const updateTodo = defineMutation({
      fn: (id: number) => {
        return { id: id + 1 };
      },
      awaits,
    });

    const client = createTestClient();
    showAll(client, todoQueries.list(1), todoQueries.detail(1));
    const result = client.mutate(updateTodo, { input: 1 });
    await sleep(0);
    settle("list", "after");

    await expect(result).resolves.toStrictEqual({ success: true, data: { id: 2 } });
    expect(awaits).toHaveBeenCalledExactlyOnceWith({ input: 1, data: { id: 2 } });
    settle("detail", "after");
  });

  it("reports a throwing function and waits for every refetch", async () => {
    const report = vi.fn<typeof globalThis.reportError>();
    vi.stubGlobal("reportError", report);
    const { todoQueries, settle } = slowQueries();
    const bug = new TypeError("data.id is undefined");

    const updateTodo = defineMutation({
      fn: (id: number) => {
        return id;
      },
      awaits: () => {
        throw bug;
      },
    });

    const client = createTestClient();
    showAll(client, todoQueries.list(1), todoQueries.detail(1));
    const ended = vi.fn<() => void>();
    const result = client.mutate(updateTodo, { input: 1 }).finally(ended);
    await sleep(0);
    settle("detail", "after");
    await sleep(0);

    expect(ended).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledExactlyOnceWith(bug);

    settle("list", "after");
    await expect(result).resolves.toStrictEqual({ success: true, data: 1 });
  });
});

describe("mutation errors", () => {
  const failure = new Error("409 Conflict");

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("turns what fn throws into an error value with the client's toError", async () => {
    const addTodo = defineMutation((_newTodo: { title: string }) => {
      throw failure;
    });

    const client = createTestClient({
      mutations: {
        toError: (error) => {
          return { kind: "unexpected", message: "conflict", cause: error };
        },
      },
    });

    const result = await client.mutate(addTodo, { input: { title: "Do Laundry" } });

    expect(result).toStrictEqual({
      success: false,
      error: { kind: "unexpected", message: "conflict", cause: failure },
    });
  });

  it("uses the definition's toError in place of the client's, with its return type", async () => {
    const clientToError = vi.fn<() => AppError>(() => {
      return { kind: "conflict", message: "client" };
    });

    const deleteTodo = defineMutation({
      fn: (_id: number) => {
        throw failure;
      },
      toError: () => {
        return { kind: "deleted" as const };
      },
    });

    const client = createTestClient({ mutations: { toError: clientToError } });
    const result = await client.mutate(deleteTodo, { input: 1 });

    expect(result).toStrictEqual({ success: false, error: { kind: "deleted" } });
    expect(clientToError).not.toHaveBeenCalled();
    expectTypeOf(result).toEqualTypeOf<MutationResult<never, { kind: "deleted" }>>();
  });

  it("without any toError, turns a thrown value into an Error that keeps it in cause", async () => {
    const thrown = { status: 500 };

    const addTodo = defineMutation(() => {
      // oxlint-disable-next-line typescript/only-throw-error -- a mutation fn may throw any value
      throw thrown;
    });

    const client = createTestClient();
    const result = await client.mutate(addTodo);

    expect(result.error).toStrictEqual(new Error(undefined, { cause: thrown }));
    expect(result.error).toHaveProperty("cause", thrown);
    await expect(
      client.mutate(
        defineMutation(() => {
          throw failure;
        })
      )
    ).resolves.toStrictEqual({ success: false, error: failure });
  });

  it("rejects with the error of fn when toError throws, and changes no cache", async () => {
    const { fns, todoQueries } = fetchedQueries();

    const addTodo = defineMutation({
      fn: () => {
        throw failure;
      },
      toError: (error) => {
        throw error;
      },
    });

    const client = createTestClient();
    await client.query(todoQueries.list("all"));
    show(client, todoQueries.list("all"));
    clearCalls(fns.list);

    await expect(client.mutate(addTodo)).rejects.toBe(failure);
    expect(fns.list).not.toHaveBeenCalled();
  });

  it("reports a throwing updates, stays a success, and invalidates everything by default", async () => {
    const report = vi.fn<typeof globalThis.reportError>();
    vi.stubGlobal("reportError", report);
    const { fns, todoQueries, labelQueries } = fetchedQueries();
    const bug = new TypeError("data.id is undefined");

    const updateTodo = defineMutation({
      fn: (newTodo: Todo) => {
        return newTodo;
      },
      updates: () => {
        throw bug;
      },
      invalidates: [],
    });

    const client = createTestClient();
    await client.query(todoQueries.list("all"));
    await client.query(labelQueries.list());
    show(client, todoQueries.list("all"));
    show(client, labelQueries.list());
    clearCalls(fns.list, fns.labels);

    await expect(client.mutate(updateTodo, { input: todo(1) })).resolves.toStrictEqual({
      success: true,
      data: todo(1),
    });
    expect(report).toHaveBeenCalledExactlyOnceWith(bug);
    expect(fns.list).toHaveBeenCalledOnce();
    expect(fns.labels).not.toHaveBeenCalled();
  });

  it("reports a throwing invalidates function and invalidates everything by default", async () => {
    const report = vi.fn<typeof globalThis.reportError>();
    vi.stubGlobal("reportError", report);
    const { fns, todoQueries } = fetchedQueries();
    const bug = new TypeError("input is undefined");

    const updateTodo = defineMutation({
      fn: (newTodo: Todo) => {
        return newTodo;
      },
      updates: ({ data, set }) => {
        set(todoQueries.detail(data.id), data);
      },
      invalidates: () => {
        throw bug;
      },
    });

    const client = createTestClient();
    await client.query(todoQueries.list("all"));
    await client.query(todoQueries.detail(1));
    show(client, todoQueries.list("all"));
    show(client, todoQueries.detail(1));
    clearCalls(fns.list, fns.detail);

    await expect(client.mutate(updateTodo, { input: todo(1) })).resolves.toMatchObject({
      success: true,
    });
    expect(report).toHaveBeenCalledExactlyOnceWith(bug);
    expect(fns.list).toHaveBeenCalledOnce();
    expect(fns.detail).not.toHaveBeenCalled();
  });
});

function heldCounts(client: QueryClient, ...entries: QueryEntry[]) {
  return entries.map((entry) => {
    return client[INTERNAL].hooks_.optimistic_?.held_(entry).length ?? 0;
  });
}

describe("the updaters a mutation holds", () => {
  it("holds the updater only for the entry its set names while fn runs", async () => {
    const { todoQueries } = fetchedQueries();
    const sent = Promise.withResolvers<null>();

    const updateTodo = defineMutation(async (_id: number) => {
      return await sent.promise;
    });

    const client = createTestClient();

    const result = updateTodo[INTERNAL](client, {
      input: 1,
      optimistic: ({ set }) => {
        set(todoQueries.detail(1), (old) => {
          return { ...old, done: true };
        });
      },
    });

    expect(heldCounts(client, todoQueries.detail(1), todoQueries.detail(2))).toStrictEqual([1, 0]);

    sent.resolve(null);
    await result;
  });
});

describe("a mutation and clear()", () => {
  it("writes and invalidates nothing after clear(), and still returns the result", async () => {
    const { fns, todoQueries } = fetchedQueries();
    const sent = Promise.withResolvers<Todo>();
    const updates = vi.fn<() => void>();

    const addTodo = defineMutation({
      fn: async (_newTodo: { title: string }) => {
        return await sent.promise;
      },
      updates,
    });

    const client = createTestClient();
    const result = client.mutate(addTodo, { input: { title: "Do Laundry" } });
    client.clear();
    await client.query(todoQueries.list("all"));
    show(client, todoQueries.list("all"));
    clearCalls(fns.list);
    sent.resolve(todo(1));

    await expect(result).resolves.toStrictEqual({ success: true, data: todo(1) });
    expect(updates).not.toHaveBeenCalled();
    expect(fns.list).not.toHaveBeenCalled();
  });

  it("ends when clear() aborts the refetch it waits for", async () => {
    const refetch = Promise.withResolvers<Todo[]>();
    let first = true;

    const todoQueries = defineQueries("todos", {
      list: async (_filters: string) => {
        if (first) {
          first = false;

          return [];
        }

        return await refetch.promise;
      },
    });

    const clearCompletedTodos = defineMutation(() => {
      return null;
    });

    const client = createTestClient();
    await client.query(todoQueries.list("all"));
    show(client, todoQueries.list("all"));
    const result = client.mutate(clearCompletedTodos);
    await sleep(0);
    client.clear();

    await expect(result).resolves.toStrictEqual({ success: true, data: null });
  });
});

function createRegisteredClients() {
  // @ts-expect-error examples/todos/api.ts registers mutationError
  createQueryClient();
  // @ts-expect-error examples/todos/api.ts registers mutationError
  createQueryClient({ queries: { staleTime: 0 } });
  createQueryClient({ mutations: { toError: toAppError } });
}

function typeErrorsWithoutToError() {
  // @ts-expect-error without toError, the error type is MutationError
  defineMutation<number, number, string>(() => {
    return 1;
  });
  // @ts-expect-error without toError, the error type is MutationError
  defineMutation<number, number, string>({
    fn: () => {
      return 1;
    },
  });
}

describe("mutation types", () => {
  it("lets a call leave out the call object only when fn takes no input", () => {
    const addTodo = defineMutation((newTodo: { title: string }) => {
      return { id: 1, ...newTodo, done: false };
    });

    const clearCompletedTodos = defineMutation(async () => {
      await sleep(0);
    });

    const misuse = (client: QueryClient) => {
      // @ts-expect-error addTodo needs its input
      void client.mutate(addTodo);
      // @ts-expect-error the input must be a new todo
      void client.mutate(addTodo, { input: 1 });
      void client.mutate(clearCompletedTodos);
      void client.mutate(clearCompletedTodos, {});
    };

    expectTypeOf(misuse).toBeFunction();
  });

  it("takes the error type from the definition's toError, and MutationError without one", () => {
    const deleteTodo = defineMutation<number, number, "deleted">({
      fn: (id) => {
        return id;
      },
      toError: () => {
        return "deleted";
      },
    });

    const toggleTodo = defineMutation((id: number) => {
      return id;
    });

    expectTypeOf(typeErrorsWithoutToError).toBeFunction();
    expectTypeOf(deleteTodo).toEqualTypeOf<MutationDefinition<number, number, "deleted">>();
    expectTypeOf(toggleTodo).toEqualTypeOf<MutationDefinition<number, number, MutationError>>();
  });

  it("requires mutations.toError once mutationError is registered", () => {
    expectTypeOf(createRegisteredClients).toBeFunction();
    expectTypeOf<MutationError>().toEqualTypeOf<AppError>();
  });

  it("gives updates, invalidates, and awaits the input and the data of fn", () => {
    const { todoQueries } = fetchedQueries();

    const updateTodo = defineMutation({
      fn: async (newTodo: Todo) => {
        await sleep(0);

        return { ...newTodo, updatedAt: 0 };
      },
      updates: ({ input, data, set }) => {
        expectTypeOf(input).toEqualTypeOf<Todo>();
        expectTypeOf(data).toEqualTypeOf<{
          updatedAt: number;
          id: number;
          title: string;
          done: boolean;
        }>();
        set(todoQueries.detail(data.id), data);
      },
      invalidates: ({ input }) => {
        return [todoQueries.detail(input.id), todoQueries.list];
      },
      awaits: ({ input, data }) => {
        expectTypeOf(input).toEqualTypeOf<Todo>();
        expectTypeOf(data.updatedAt).toEqualTypeOf<number>();

        return [todoQueries.detail(data.id)];
      },
    });

    expectTypeOf(updateTodo).not.toBeAny();
  });
});
