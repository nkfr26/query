import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

import { labelQueries, todoQueries } from "../../examples/todos/queries.ts";
import type { Label, Todo } from "../../examples/todos/types.ts";
import { ENTRY } from "../../src/core/types.ts";
import { defineQueries } from "../../src/index.ts";
import type { QueryEntry } from "../../src/index.ts";

interface Search {
  q: string;
  page?: number | undefined;
  tags?: { kind: string; ids: number[] };
}

const searchQueries = defineQueries("search", {
  results: (input: Search) => {
    return [input.q];
  },
});

function keyOf(entry: QueryEntry): string {
  return entry[ENTRY].key;
}

describe("entry key", () => {
  it("is the same for inputs whose properties are in a different order", () => {
    expect(keyOf(searchQueries.results({ q: "react", page: 2 }))).toBe(
      keyOf(searchQueries.results({ page: 2, q: "react" }))
    );
    expect(keyOf(searchQueries.results({ q: "react", tags: { kind: "a", ids: [1, 2] } }))).toBe(
      keyOf(searchQueries.results({ tags: { ids: [1, 2], kind: "a" }, q: "react" }))
    );
  });

  it("treats a property set to undefined as absent", () => {
    expect(keyOf(searchQueries.results({ q: "react", page: undefined }))).toBe(
      keyOf(searchQueries.results({ q: "react" }))
    );
  });

  it("makes list() and list(undefined) the same entry", () => {
    expect(keyOf(labelQueries.list())).toBe(keyOf(labelQueries.list(undefined)));
  });

  it("differs by namespace, definition, input, and array order", () => {
    const keys = [
      keyOf(todoQueries.list("all")),
      keyOf(todoQueries.list("done")),
      keyOf(labelQueries.list()),
      keyOf(labelQueries.list(null)),
      keyOf(todoQueries.detail(1)),
      keyOf(searchQueries.results({ q: "react", tags: { kind: "a", ids: [1, 2] } })),
      keyOf(searchQueries.results({ q: "react", tags: { kind: "a", ids: [2, 1] } })),
    ];

    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe(defineQueries, () => {
  it("does not fetch when an entry is created", () => {
    const fn = vi.fn<(id: number) => number>((id) => {
      return id;
    });

    const queries = defineQueries("todos", { detail: fn });
    queries.detail(1);
    expect(fn).not.toHaveBeenCalled();
  });

  it("puts the definition's staleTime on its entries", () => {
    expect(todoQueries.detail(1).staleTime).toBe(5000);
    expect(labelQueries.list().staleTime).toBe(Infinity);
    expect(todoQueries.list("all")).not.toHaveProperty("staleTime");
  });

  it("keeps the symbol key when an entry is spread", () => {
    const entry = todoQueries.detail(1);
    const spread = { ...entry, staleTime: Infinity };
    expect(spread[ENTRY]).toBe(entry[ENTRY]);
    expect(spread.staleTime).toBe(Infinity);
  });
});

describe("definition types", () => {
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
        // @ts-expect-error select belongs to useQuery, not to the definition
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
