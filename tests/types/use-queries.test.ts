import { describe, expectTypeOf, it } from "vite-plus/test";

import { projectQueries } from "../../examples/todos/queries.ts";
import type { ProjectPage, Todo } from "../../examples/todos/types.ts";
import { defineQueries, infinite, useIsFetching, useQueries, useQuery } from "../../src/index.ts";
import type {
  InfiniteData,
  InfiniteQueryDefinition,
  InfiniteQueryEntry,
  InfiniteQueryResult,
  QueryClient,
  QueryContext,
  QueryDefinition,
  QueryEntry,
  QueryResult,
  QueryScope,
  Updater,
} from "../../src/index.ts";

type Plain = QueryEntry<string, number>;

type Infinite = InfiniteQueryEntry<InfiniteData<boolean, number>, string>;

type Kind = Plain | Infinite;

type Combinations<T extends readonly unknown[]> = T extends readonly [infer H, ...infer R]
  ? H extends unknown
    ? [H, ...Combinations<R>]
    : never
  : [];

type UpToThree<T> = [] | Combinations<[T]> | Combinations<[T, T]> | Combinations<[T, T, T]>;

type Results<E extends readonly QueryEntry[]> = ReturnType<typeof useQueries<E>>;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

type DataOf<E> = E extends QueryEntry<infer T> ? T : never;

type Matches<E, R> = [
  Same<
    R extends { readonly fetchNextPage: () => Promise<void> } ? true : false,
    E extends Infinite ? true : false
  >,
  Same<R extends { readonly data: infer D } ? D : never, DataOf<E>>,
];

type Mistyped<E extends readonly QueryEntry[]> = E extends unknown
  ? {
      readonly [K in keyof E]: Matches<E[K], Results<E>[K]> extends [true, true] ? never : E;
    }[number]
  : never;

type Accepts<E extends readonly QueryEntry[]> = E extends Parameters<typeof useQueries<E>>[0]
  ? true
  : false;

type HasGcTime<E extends readonly unknown[]> = E[number] extends infer X
  ? X extends { readonly gcTime: number }
    ? true
    : never
  : never;

type WronglyJudged<E extends readonly QueryEntry[]> = E extends unknown
  ? Same<Accepts<E>, [HasGcTime<E>] extends [never] ? true : false> extends true
    ? never
    : E
  : never;

function fetchTodo(id: number, _context: QueryContext): Todo {
  return { id, title: "Do Laundry", done: false };
}

const markDone: Updater<Todo, number> = (old) => {
  return { ...old, done: true };
};

describe("the types of useQueries, over every list of up to three entries", () => {
  it("give each result the data of its entry, and fetchNextPage only for an infinite one", () => {
    expectTypeOf<Mistyped<UpToThree<Kind>>>().toEqualTypeOf<never>();
  });

  it("reject gcTime on an element at any position", () => {
    expectTypeOf<
      WronglyJudged<UpToThree<Kind | (Plain & { readonly gcTime: number })>>
    >().toEqualTypeOf<never>();
  });
});

describe("useQuery and useIsFetching types", () => {
  it("types useQuery, useIsFetching, and rejects options that belong elsewhere", () => {
    const todoQueries = defineQueries("todos", { detail: fetchTodo });

    const useTypeChecks = (scope: QueryScope) => {
      const { data, confirmed } = useQuery(todoQueries.detail(1));

      expectTypeOf(data).toEqualTypeOf<Todo>();
      expectTypeOf(confirmed).toEqualTypeOf<Todo>();
      expectTypeOf(useIsFetching()).toEqualTypeOf<boolean>();
      expectTypeOf(useIsFetching(scope)).toEqualTypeOf<boolean>();
      expectTypeOf(useIsFetching(todoQueries.detail(1))).toEqualTypeOf<boolean>();
      expectTypeOf(useIsFetching(todoQueries.detail)).toEqualTypeOf<boolean>();
      expectTypeOf(useIsFetching(todoQueries)).toEqualTypeOf<boolean>();

      // @ts-expect-error gcTime belongs to the definition or the client
      useQuery({ ...todoQueries.detail(1), gcTime: 1000 });
      // @ts-expect-error useQueries elements take no gcTime either
      useQueries([{ ...todoQueries.detail(1), gcTime: 1000 }]);
      // @ts-expect-error useQuery takes an entry, not a definition
      useQuery(todoQueries.detail);
    };

    expectTypeOf(useTypeChecks).toBeFunction();
  });

  it("names the fn context, the definitions, the updater, and the results", () => {
    const todoQueries = defineQueries("todos", {
      detail: fetchTodo,
      pages: infinite({
        fn: (_, { pageParam }) => {
          return [pageParam];
        },
        initialPageParam: 0,
        getNextPageParam: ({ lastPageParam }) => {
          return lastPageParam + 1;
        },
      }),
    });

    const useTypeChecks = (client: QueryClient) => {
      client.set(todoQueries.detail, markDone);

      expectTypeOf(todoQueries.detail).toEqualTypeOf<QueryDefinition<Todo, number>>();
      expectTypeOf(todoQueries.pages).toEqualTypeOf<
        InfiniteQueryDefinition<InfiniteData<number[], number>>
      >();
      expectTypeOf(useQuery(todoQueries.detail(1))).toEqualTypeOf<QueryResult<Todo>>();
      expectTypeOf(useQuery(todoQueries.pages())).toEqualTypeOf<
        InfiniteQueryResult<InfiniteData<number[], number>>
      >();
    };

    expectTypeOf(useTypeChecks).toBeFunction();
  });
});

describe("infinite query types", () => {
  it("infers lastPage from fn and the data from the pages", () => {
    expectTypeOf(projectQueries.list()).toEqualTypeOf<
      InfiniteQueryEntry<InfiniteData<ProjectPage, number>>
    >();

    defineQueries("projects", {
      list: infinite({
        fn: (cursor: string, { pageParam }) => {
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
