import { describe, expectTypeOf, it } from "vite-plus/test";

import type { DefinitionInput } from "../../src/core/types.ts";
import type { defineQueries } from "../../src/index.ts";

type Accepts<D extends Record<string, DefinitionInput<unknown, unknown>>> = D extends Parameters<
  typeof defineQueries<D>
>[1]
  ? true
  : false;

type DefinitionWith<O> = Record<"detail", { readonly fn: (id: number) => number } & O>;

type UnsupportedOption =
  | "select"
  | "enabled"
  | "retry"
  | "retryDelay"
  | "retryOnMount"
  | "refetchInterval"
  | "refetchIntervalInBackground"
  | "refetchOnMount"
  | "refetchOnWindowFocus"
  | "refetchOnReconnect"
  | "placeholderData"
  | "initialData"
  | "initialDataUpdatedAt"
  | "meta"
  | "queryKey"
  | "queryFn"
  | "queryKeyHashFn"
  | "networkMode"
  | "notifyOnChangeProps"
  | "structuralSharing"
  | "throwOnError"
  | "subscribed"
  | "persister"
  | "behavior"
  | "initialPageParam"
  | "getNextPageParam"
  | "getPreviousPageParam"
  | "maxPages"
  | "cacheTime"
  | "suspense"
  | "useErrorBoundary"
  | "keepPreviousData"
  | "onSuccess"
  | "onError"
  | "onSettled"
  | "invalidates"
  | "updates"
  | "toError"
  | "optimistic"
  | "input"
  | "key"
  | "stalTime"
  | "staletime"
  | "gctime"
  | "GcTime";

type WronglyAccepted<K extends string> = K extends unknown
  ? Accepts<DefinitionWith<{ readonly [P in K]: 1 }>> extends true
    ? K
    : never
  : never;

type WronglyRejected<O> = O extends unknown
  ? Accepts<DefinitionWith<O>> extends true
    ? never
    : O
  : never;

describe("the options a query definition accepts, over every option name", () => {
  it("rejects each name other than fn, staleTime, and gcTime", () => {
    expectTypeOf<WronglyAccepted<UnsupportedOption>>().toEqualTypeOf<never>();
  });

  it("accepts fn with any combination of staleTime and gcTime", () => {
    expectTypeOf<
      WronglyRejected<
        | object
        | { readonly staleTime: number }
        | { readonly gcTime: number }
        | { readonly staleTime: number; readonly gcTime: number }
      >
    >().toEqualTypeOf<never>();
  });
});
