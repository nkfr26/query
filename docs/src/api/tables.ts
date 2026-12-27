import type { DefinitionOptions, OptimisticMutationCall } from "../../../src/core/types.ts";
import type {
  defineMutation,
  infinite,
  InfiniteData,
  InfiniteQueryResult,
  InjectQueryDataOptions,
  QueryClient,
  QueryClientOptions,
  QueryContext,
  ScopeDescription,
  useMutation,
} from "../../../src/index.ts";

type QueriesOptions = NonNullable<QueryClientOptions["queries"]>;

type InfiniteOptions<Input, Page, PageParam> = Parameters<
  typeof infinite<Input, Page, PageParam>
>[0];

type AllMutationOptions<Input, Data, E> = Parameters<typeof defineMutation<Input, Data, E>>[0];

type MutationOptions<Input, Data, E> = Omit<AllMutationOptions<Input, Data, E>, "toError"> &
  Partial<Pick<AllMutationOptions<Input, Data, E>, "toError">>;

export type CallName =
  | keyof typeof import("../../../src/index.ts")
  | `client.${Extract<keyof QueryClient, string>}`
  | keyof ReturnType<typeof useMutation>;

export interface Tables<Input = unknown, Data = unknown, Page = unknown, PageParam = unknown> {
  queriesOptions: QueriesOptions;
  onErrorContext: Parameters<NonNullable<QueriesOptions["onError"]>>[1];
  definitionOptions: DefinitionOptions<Input, Data>;
  queryContext: QueryContext;
  result: InfiniteQueryResult<Data>;
  infiniteOptions: InfiniteOptions<Input, Page, PageParam>;
  nextPageContext: Parameters<InfiniteOptions<Input, Page, PageParam>["getNextPageParam"]>[0];
  infiniteData: InfiniteData<Page, PageParam>;
  scopeDescription: ScopeDescription;
  mutationOptions: MutationOptions<Input, Data, Error>;
  updatesContext: Parameters<NonNullable<MutationOptions<Input, Data, Error>["updates"]>>[0];
  mutationCall: OptimisticMutationCall<Input>;
  injectQueryDataOptions: InjectQueryDataOptions;
}
