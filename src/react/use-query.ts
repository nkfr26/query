import type { QueryEntry } from "../core/types.ts";
import { useResults } from "./use-queries.ts";
import type { QueryResult, Select } from "./use-queries.ts";

export function useQuery<T, S = T>(
  options: QueryEntry<T> & { readonly select?: (data: T) => S }
): QueryResult<S, T> {
  // SAFETY: select only ever receives the data of this entry, which has type T.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const select = options.select as Select | undefined;
  const [result] = useResults([options], select);

  // SAFETY: the result reads this entry's data, through select when it is given.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return result as QueryResult<S, T>;
}
