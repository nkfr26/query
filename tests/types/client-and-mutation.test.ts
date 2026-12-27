import { describe, expectTypeOf, it } from "vite-plus/test";

import { toAppError } from "../../examples/todos/errors.ts";
import type { AppError } from "../../examples/todos/errors.ts";
import type { Todo } from "../../examples/todos/types.ts";
import { createQueryClient, defineMutation, defineQueries, useMutation } from "../../src/index.ts";
import type {
  MutationDefinition,
  MutationError,
  MutationResult,
  QueryClient,
  QueryEntry,
} from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

function fetchTodo(id: number): Todo {
  return { id, title: "Do Laundry", done: false };
}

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

describe("client method types", () => {
  it("accept only the scope levels each method takes and reject unknown entry options", () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });
    const client = createTestClient();

    const checks = async () => {
      expectTypeOf(client.get(todoQueries.detail(1))).toEqualTypeOf<Todo | undefined>();
      expectTypeOf(client.get(todoQueries.detail)).toEqualTypeOf<
        [QueryEntry<Todo, number>, Todo][]
      >();

      // @ts-expect-error get takes a definition or an entry, not a namespace
      client.get(todoQueries);
      // @ts-expect-error set takes a definition or an entry, not a namespace
      client.set(todoQueries, fetchTodo(1));
      // @ts-expect-error a scope is a definition, not a string key
      await client.invalidate("todos");
      // @ts-expect-error a definition takes an updater, not a value
      client.set(todoQueries.detail, fetchTodo(1));
      // @ts-expect-error query takes an entry, not a definition
      await client.query(todoQueries.detail);
      // @ts-expect-error remove takes an entry, not a definition
      client.remove(todoQueries.detail);
      // @ts-expect-error remove takes an entry, not a namespace
      client.remove(todoQueries);

      await client.query({
        ...todoQueries.detail(1),
        // @ts-expect-error unknown options are not part of a query entry
        select: (data: Todo) => {
          return data.title;
        },
      });
    };

    expectTypeOf(checks).toBeFunction();
  });
});

describe("mutation types", () => {
  it("lets a call leave out the call object only when fn takes no input", () => {
    const addTodo = defineMutation((newTodo: { title: string }) => {
      return { id: 1, ...newTodo, done: false };
    });

    const clearCompletedTodos = defineMutation(() => {});

    const misuse = (client: QueryClient) => {
      // @ts-expect-error addTodo needs its input
      void client.mutate(addTodo);
      // @ts-expect-error the input must be a new todo
      void client.mutate(addTodo, { input: 1 });
      void client.mutate(clearCompletedTodos);
      void client.mutate(clearCompletedTodos, {});
    };

    const useHookChecks = () => {
      const { mutate, action } = useMutation(addTodo);
      // @ts-expect-error addTodo needs its input
      void mutate();
      // @ts-expect-error addTodo needs its input
      void action(null);
      void action(null, { input: { title: "Do Laundry" } });
      void action(null, "reset");
    };

    expectTypeOf(misuse).toBeFunction();
    expectTypeOf(useHookChecks).toBeFunction();
  });

  it("takes the error type from the definition's toError, and MutationError without one", () => {
    const deleteTodo = defineMutation<number, number, { readonly kind: "deleted" }>({
      fn: (id) => {
        return id;
      },
      toError: () => {
        return { kind: "deleted" };
      },
    });

    const toggleTodo = defineMutation((id: number) => {
      return id;
    });

    const checkResult = async (client: QueryClient) => {
      const result = await client.mutate(deleteTodo, { input: 1 });
      expectTypeOf(result).toEqualTypeOf<MutationResult<number, { readonly kind: "deleted" }>>();
    };

    expectTypeOf(typeErrorsWithoutToError).toBeFunction();
    expectTypeOf(checkResult).toBeFunction();
    expectTypeOf(deleteTodo).toEqualTypeOf<
      MutationDefinition<number, number, { readonly kind: "deleted" }>
    >();
    expectTypeOf(toggleTodo).toEqualTypeOf<MutationDefinition<number, number, MutationError>>();
  });

  it("requires mutations.toError once mutationError is registered", () => {
    expectTypeOf(createRegisteredClients).toBeFunction();
    expectTypeOf<MutationError>().toEqualTypeOf<AppError>();
  });

  it("gives updates, invalidates, and awaits the input and the data of fn", () => {
    const todoQueries = defineQueries("todos", {
      list: (filter: string) => {
        return [filter];
      },
      detail: fetchTodo,
    });

    const updateTodo = defineMutation({
      fn: (newTodo: Todo) => {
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

  it("takes optimistic in useMutation calls and not in client.mutate", () => {
    const letters = defineQueries("letters", {
      letter: (id: number) => {
        return `L${id}`;
      },
    });

    const clearCompletedTodos = defineMutation(() => {});

    const useHookChecks = () => {
      const { mutate: clearCompleted } = useMutation(clearCompletedTodos);

      void clearCompleted({
        optimistic: ({ set }) => {
          set(letters.letter, (old) => {
            return old.trim();
          });
          // @ts-expect-error a definition takes an updater, not a value
          set(letters.letter, "A");
        },
      });
    };

    const misuse = (client: QueryClient) => {
      void client.mutate(clearCompletedTodos, {
        // @ts-expect-error client.mutate has no screen to show a prediction on
        optimistic: () => {
          return null;
        },
      });
    };

    expectTypeOf(useHookChecks).toBeFunction();
    expectTypeOf(misuse).toBeFunction();
  });
});
