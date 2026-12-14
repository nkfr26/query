import type { InfiniteQueryEntry, QueryEntry } from "../core/types.ts";
import type { InfiniteQueryResult, QueryResult } from "./use-base-query.ts";
import { useQueries } from "./use-queries.ts";

export function useQuery<T>(entry: InfiniteQueryEntry<T>): InfiniteQueryResult<T>;

export function useQuery<T>(entry: QueryEntry<T>): QueryResult<T>;

export function useQuery<T>(entry: QueryEntry<T>): QueryResult<T> {
  return useQueries([entry])[0];
}
