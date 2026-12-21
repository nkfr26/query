export { createQueryClient } from "./query-client.ts";

export type { QueryClient, QueryClientOptions, Updater } from "./query-client.ts";

export { noop } from "./utils.ts";

export { defineMutation } from "./define-mutation.ts";

export { defineQueries } from "./define-queries.ts";

export { infinite } from "./infinite.ts";

export type { InfiniteData } from "./infinite.ts";

export { describeScope } from "./describe-scope.ts";

export { injectQueryData, receiveQueryData } from "./transfer.ts";

export type { InjectQueryDataOptions } from "./transfer.ts";

export type { ScopeDescription } from "./describe-scope.ts";

export type {
  InfiniteQueryDefinition,
  InfiniteQueryEntry,
  MutationDefinition,
  MutationError,
  MutationResult,
  QueryContext,
  QueryDefinition,
  QueryEntry,
  QueryScope,
  Register,
} from "./types.ts";
