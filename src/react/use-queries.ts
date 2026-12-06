import type { ENTRY, InfiniteQueryEntry, QueryEntry } from "../core/types.ts";
import { useBaseQuery } from "./use-base-query.ts";
import type { InfiniteQueryResult, QueryResult } from "./use-base-query.ts";

type ResultOf<E> =
  E extends InfiniteQueryEntry<infer T>
    ? InfiniteQueryResult<T>
    : E extends QueryEntry<infer T>
      ? QueryResult<T>
      : never;

type OnlyEntryProperties<E> = {
  readonly [P in keyof E]: P extends typeof ENTRY | "staleTime" ? E[P] : never;
};

export function useQueries<const E extends readonly QueryEntry[]>(
  entries: E & { readonly [K in keyof E]: OnlyEntryProperties<E[K]> }
): { readonly [K in keyof E]: ResultOf<E[K]> } {
  // SAFETY: each result reads the data of the entry at the same position, and has fetchNextPage and
  // hasNextPage when that entry is infinite, as ResultOf says.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useBaseQuery(entries, undefined) as { readonly [K in keyof E]: ResultOf<E[K]> };
}
