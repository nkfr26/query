import type { QueryClient } from "./client.ts";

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

interface QueryContext {
  readonly signal: AbortSignal;
  readonly client: QueryClient;
}

// The method form makes `input` bivariant, so a definition with a typed `input` still fits the
// `unknown` constraint while an untyped one is inferred as `unknown`.
type QueryFn<I, T> = {
  // oxlint-disable-next-line typescript/method-signature-style
  method(input: I, context: QueryContext): T | Promise<T>;
}["method"];

interface DefinitionOptions<I, T> {
  fn: QueryFn<I, T>;
  staleTime?: number;
  gcTime?: number;
}

export type DefinitionOptionKey = keyof DefinitionOptions<unknown, unknown>;

export type DefinitionInput<I, T> = QueryFn<I, T> | DefinitionOptions<I, T>;

export interface DefinitionState<T = unknown, I = unknown> {
  readonly namespace: string;
  readonly name: string;
  readonly fn: QueryFn<I, T>;
  readonly staleTime: number | undefined;
  readonly gcTime: number | undefined;
  readonly behavior: undefined;
}

export interface QueryEntry<T = unknown, I = unknown> {
  readonly [ENTRY]: {
    readonly definition: DefinitionState<T, I>;
    readonly input: I;
    readonly key: string;
  };
  readonly staleTime?: number;
}

export interface QueryDefinition<T = unknown, I = unknown> {
  (...input: undefined extends I ? [input?: I] : [input: I]): QueryEntry<T, I>;
  readonly [DEFINITION]: DefinitionState<T, I>;
}

export type QueryNamespace<D> = {
  readonly [K in keyof D]: D[K] extends DefinitionInput<infer I, infer T>
    ? QueryDefinition<Awaited<T>, I>
    : never;
} & { readonly [NAMESPACE]: string };

export type QueryScope =
  | { readonly [NAMESPACE]: string }
  | { readonly [DEFINITION]: DefinitionState }
  | QueryEntry;
