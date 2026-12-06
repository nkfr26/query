import { describe, expectTypeOf, it } from "vite-plus/test";

import type { InfiniteData, InfiniteQueryEntry, QueryEntry, useQueries } from "../../src/index.ts";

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
