import type { InfiniteQueryEntry, QueryEntry } from "../core/types.ts";
import { useBaseQuery } from "./use-base-query.ts";
import type { InfiniteQueryResult, QueryResult, Select } from "./use-base-query.ts";

export function useQuery<T, S = T>(
  options: InfiniteQueryEntry<T> & { readonly select?: (data: T) => S }
): InfiniteQueryResult<S, T>;

export function useQuery<T, S = T>(
  options: QueryEntry<T> & { readonly select?: (data: T) => S }
): QueryResult<S, T>;

export function useQuery<T, S = T>(
  options: QueryEntry<T> & { readonly select?: (data: T) => S }
): QueryResult<S, T> {
  // SAFETY: select only ever receives the data of this entry, which has type T.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const select = options.select as Select | undefined;
  const [result] = useBaseQuery([options], select);

  // SAFETY: the result reads this entry's data, through select when it is given, and has
  // fetchNextPage and hasNextPage when the entry is infinite.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return result as QueryResult<S, T>;
}
