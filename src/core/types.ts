import type { QueryClient } from "./query-client.ts";
import type { FetchTarget } from "./query.ts";

export const NAMESPACE: unique symbol =
  /* @__PURE__ */
  Symbol("namespace");

export const DEFINITION: unique symbol =
  /* @__PURE__ */
  Symbol("definition");

export const ENTRY: unique symbol =
  /* @__PURE__ */
  Symbol("entry");

export const INTERNAL: unique symbol =
  /* @__PURE__ */
  Symbol("internal");

export interface QueryContext {
  readonly signal: AbortSignal;
  readonly client: QueryClient;
}

type QueryFn<I, T> = {
  // oxlint-disable-next-line typescript/method-signature-style -- the method form makes `input` bivariant, so a typed `input` fits the `unknown` constraint and an untyped one is inferred as `unknown`
  method(input: I, context: QueryContext): T | Promise<T>;
}["method"];

/* oxlint-disable typescript/method-signature-style -- the method form makes the data and input bivariant, so a behavior of any definition fits `DefinitionState<unknown, unknown>` */
export interface QueryBehavior<T = unknown, I = unknown> {
  fetch_(input: I, context: QueryContext, data: T | undefined, target: FetchTarget): Promise<T>;
  hasNextPage_(data: T): boolean;
  fetchNextPage_(client: QueryClient, entry: QueryEntry<T, I>): Promise<void>;
}
/* oxlint-enable typescript/method-signature-style */

export interface DefinitionOptions<I, T> {
  fn: QueryFn<I, T>;
  staleTime?: number;
  gcTime?: number;
}

export type DefinitionOptionKey = keyof DefinitionOptions<unknown, unknown>;

export type DefinitionInput<I, T> = QueryFn<I, T> | DefinitionOptions<I, T>;

export interface InfiniteDefinitionInput<I, T> {
  readonly staleTime?: number;
  readonly gcTime?: number;
  readonly [INTERNAL]: QueryBehavior<T, I>;
}

export type DefinitionState<T = unknown, I = unknown> = {
  readonly namespace_: string;
  readonly name_: string;
  readonly staleTime_: number | undefined;
  readonly gcTime_: number | undefined;
} & (
  | { readonly fn_: QueryFn<I, T>; readonly behavior_: undefined }
  | { readonly fn_: undefined; readonly behavior_: QueryBehavior<T, I> }
);

export interface QueryEntry<T = unknown, I = unknown> {
  readonly [ENTRY]: {
    readonly definition_: DefinitionState<T, I>;
    readonly input_: I;
    readonly queryHash_: string;
  };
  readonly staleTime?: number;
}

export interface InfiniteQueryEntry<T = unknown, I = unknown> extends QueryEntry<T, I> {
  readonly [ENTRY]: {
    readonly definition_: DefinitionState<T, I> & { readonly behavior_: QueryBehavior<T, I> };
    readonly input_: I;
    readonly queryHash_: string;
  };
}

type EntryInput<I> = undefined extends I ? [input?: I] : [input: I];

export interface QueryDefinition<T = unknown, I = unknown> {
  (...input: EntryInput<I>): QueryEntry<T, I>;
  readonly [DEFINITION]: DefinitionState<T, I>;
}

export interface InfiniteQueryDefinition<T = unknown, I = unknown> extends QueryDefinition<T, I> {
  (...input: EntryInput<I>): InfiniteQueryEntry<T, I>;
}

export type QueryNamespace<D> = {
  readonly [K in keyof D]: D[K] extends InfiniteDefinitionInput<infer I, infer T>
    ? InfiniteQueryDefinition<T, I>
    : D[K] extends DefinitionInput<infer I, infer T>
      ? QueryDefinition<Awaited<T>, I>
      : never;
} & { readonly [NAMESPACE]: string };

export type QueryScope =
  | { readonly [NAMESPACE]: string }
  | { readonly [DEFINITION]: DefinitionState }
  | QueryEntry;

// oxlint-disable-next-line typescript/no-empty-interface, typescript/no-empty-object-type -- apps add `mutationError` to it with declaration merging
export interface Register {}

export type MutationError = Register extends { readonly mutationError: infer E } ? E : Error;

export type MutationResult<T, E = MutationError> =
  | { success: true; data: T; error?: never }
  | { success: false; error: E; data?: never };

export interface MutationCall<I> {
  readonly input: I;
}

export interface OptimisticMutationCall<I> extends MutationCall<I> {
  readonly optimistic?: (context: { readonly set: QueryClient["set"] }) => void;
}

export type MutationArgs<I, C extends MutationCall<I> = MutationCall<I>> = undefined extends I
  ? [call?: Partial<C>]
  : [call: C];

export interface MutationDefinition<I, T, E> {
  readonly [INTERNAL]: (
    client: QueryClient,
    call: Partial<OptimisticMutationCall<I>> | undefined
  ) => Promise<MutationResult<T, E>>;
}
