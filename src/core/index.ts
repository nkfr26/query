export { createQueryClient } from "./client.ts";

export type { QueryClient, QueryClientOptions } from "./client.ts";

export { defineMutation } from "./mutation.ts";

export { defineQueries } from "./define.ts";

export { infinite } from "./infinite.ts";

export type { InfiniteData } from "./infinite.ts";

export { describeScope } from "./scope.ts";

export { injectQueryData, receiveQueryData } from "./transfer.ts";

export type { InjectQueryDataOptions } from "./transfer.ts";

export type { ScopeDescription } from "./scope.ts";

export type {
  InfiniteQueryEntry,
  MutationDefinition,
  MutationError,
  MutationResult,
  QueryEntry,
  QueryScope,
  Register,
} from "./types.ts";
