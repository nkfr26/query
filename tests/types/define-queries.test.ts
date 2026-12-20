import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import { labelQueries, todoQueries } from "../../examples/todos/queries.ts";
import type { Label, Todo } from "../../examples/todos/types.ts";
import type { DefinitionInput } from "../../src/core/types.ts";
import { defineQueries } from "../../src/index.ts";
import type { QueryEntry } from "../../src/index.ts";

type Accepts<D extends Record<string, DefinitionInput<unknown, unknown>>> = D extends Parameters<
  typeof defineQueries<D>
>[1]
  ? true
  : false;

type DefinitionWith<O> = Record<"detail", { readonly fn: (id: number) => number } & O>;

type UnsupportedOption =
  | "select"
  | "enabled"
  | "retry"
  | "retryDelay"
  | "retryOnMount"
  | "refetchInterval"
  | "refetchIntervalInBackground"
  | "refetchOnMount"
  | "refetchOnWindowFocus"
  | "refetchOnReconnect"
  | "placeholderData"
  | "initialData"
  | "initialDataUpdatedAt"
  | "meta"
  | "queryKey"
  | "queryFn"
  | "queryKeyHashFn"
  | "networkMode"
  | "notifyOnChangeProps"
  | "structuralSharing"
  | "throwOnError"
  | "subscribed"
  | "persister"
  | "behavior"
  | "initialPageParam"
  | "getNextPageParam"
  | "getPreviousPageParam"
  | "maxPages"
  | "cacheTime"
  | "suspense"
  | "useErrorBoundary"
  | "keepPreviousData"
  | "onSuccess"
  | "onError"
  | "onSettled"
  | "invalidates"
  | "updates"
  | "toError"
  | "optimistic"
  | "input"
  | "key"
  | "stalTime"
  | "staletime"
  | "gctime"
  | "GcTime";

type WronglyAccepted<K extends string> = K extends unknown
  ? Accepts<DefinitionWith<{ readonly [P in K]: 1 }>> extends true
    ? K
    : never
  : never;

type WronglyRejected<O> = O extends unknown
  ? Accepts<DefinitionWith<O>> extends true
    ? never
    : O
  : never;

describe("the options a query definition accepts, over every option name", () => {
  it("rejects each name other than fn, staleTime, and gcTime", () => {
    expectTypeOf<WronglyAccepted<UnsupportedOption>>().toEqualTypeOf<never>();
  });

  it("accepts fn with any combination of staleTime and gcTime", () => {
    expectTypeOf<
      WronglyRejected<
        | object
        | { readonly staleTime: number }
        | { readonly gcTime: number }
        | { readonly staleTime: number; readonly gcTime: number }
      >
    >().toEqualTypeOf<never>();
  });

  it("infers the data and input types from fn", () => {
    expectTypeOf(todoQueries.list("all")).toEqualTypeOf<QueryEntry<Todo[], string>>();
    expectTypeOf(todoQueries.detail(1)).toEqualTypeOf<QueryEntry<Todo, number>>();
    expectTypeOf(labelQueries.list()).toEqualTypeOf<QueryEntry<Label[]>>();
  });

  it("requires the input that fn declares", () => {
    expectTypeOf(todoQueries.list).parameters.toEqualTypeOf<[input: string]>();
    // @ts-expect-error filters is missing
    todoQueries.list();
    // @ts-expect-error id must be a number
    todoQueries.detail("1");
  });

  it("rejects list() when fn is written TanStack-style as ({ signal }) => ...", () => {
    const mistakeQueries = defineQueries("mistake", {
      list: ({ signal }) => {
        return signal !== undefined;
      },
    });

    expectTypeOf(mistakeQueries.list).parameters.not.toEqualTypeOf<[input?: unknown]>();
    // @ts-expect-error input is missing, because { signal } became the input
    mistakeQueries.list();
  });

  it("accepts list() when fn takes (_, { signal })", () => {
    const fineQueries = defineQueries("fine", {
      list: (_, { signal }) => {
        return [signal];
      },
    });

    expectTypeOf(fineQueries.list()).toEqualTypeOf<QueryEntry<AbortSignal[]>>();
  });

  it("rejects a definition option other than fn, staleTime, and gcTime", () => {
    const selectQueries = defineQueries("select", {
      detail: {
        fn: (id: number) => {
          return { id, title: "Do Laundry" };
        },
        staleTime: 1000,
        gcTime: 1000,
        // @ts-expect-error unknown options are not part of a definition
        select: (todo: { title: string }) => {
          return todo.title;
        },
      },
    });

    expectTypeOf(selectQueries.detail(1)).toEqualTypeOf<
      QueryEntry<{ id: number; title: string }, number>
    >();
  });

  it("accepts a spread entry with staleTime and rejects gcTime or a missing entry", () => {
    const withStaleTime: QueryEntry<Todo, number> = { ...todoQueries.detail(1), staleTime: 0 };
    // @ts-expect-error gcTime is not an entry property
    const withGcTime: QueryEntry<Todo, number> = { ...todoQueries.detail(1), gcTime: 0 };
    // @ts-expect-error a plain object is not an entry
    const withoutEntry: QueryEntry<Todo, number> = { staleTime: 0 };
    expect([withStaleTime, withGcTime, withoutEntry]).toHaveLength(3);
  });
});
