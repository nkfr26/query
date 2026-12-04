import { createQueryClient } from "../../src/index.ts";
import type { QueryClient, QueryClientOptions } from "../../src/index.ts";

export type TestClientOptions = Omit<QueryClientOptions, "mutations"> & {
  readonly mutations?: QueryClientOptions["mutations"];
};

export function createTestClient(options: TestClientOptions = {}): QueryClient {
  // SAFETY: examples/todos/api.ts registers mutationError for the whole program, which makes
  // mutations.toError required. These clients stand for an app that registers nothing, and
  // createQueryClient accepts options without mutations at runtime.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return createQueryClient(options as QueryClientOptions);
}
