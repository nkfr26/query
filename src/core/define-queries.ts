import { DEFINITION, ENTRY, INTERNAL, NAMESPACE } from "./types.ts";
import type {
  DefinitionInput,
  DefinitionOptionKey,
  DefinitionOptions,
  DefinitionState,
  InfiniteDefinitionInput,
  QueryEntry,
  QueryNamespace,
} from "./types.ts";
import { hashKey } from "./utils.ts";

type OnlyDefinitionOptions<D> = {
  readonly [K in keyof D]: D[K] extends { fn: unknown }
    ? { readonly [P in keyof D[K]]: P extends DefinitionOptionKey ? D[K][P] : never }
    : D[K];
};

export function createEntry<T, I>(definition: DefinitionState<T, I>, input: I): QueryEntry<T, I> {
  const entry = {
    [ENTRY]: { definition_: definition, input_: input, queryHash_: hashKey(definition, input) },
  };

  return definition.staleTime_ === undefined
    ? entry
    : { ...entry, staleTime: definition.staleTime_ };
}

function stateOf<T, I>(
  namespace: string,
  name: string,
  input: DefinitionInput<I, T> | InfiniteDefinitionInput<I, T>
): DefinitionState<T, I> {
  if (INTERNAL in input) {
    const { staleTime, gcTime, [INTERNAL]: behavior } = input;

    return {
      namespace_: namespace,
      name_: name,
      staleTime_: staleTime,
      gcTime_: gcTime,
      fn_: undefined,
      behavior_: behavior,
    };
  }

  const { fn, staleTime, gcTime }: DefinitionOptions<I, T> = "fn" in input ? input : { fn: input };

  return {
    namespace_: namespace,
    name_: name,
    staleTime_: staleTime,
    gcTime_: gcTime,
    fn_: fn,
    behavior_: undefined,
  };
}

function createDefinition<T, I>(
  namespace: string,
  name: string,
  input: DefinitionInput<I, T> | InfiniteDefinitionInput<I, T>
) {
  const definition = stateOf(namespace, name, input);

  return Object.assign(
    (entryInput: I) => {
      return createEntry(definition, entryInput);
    },
    { [DEFINITION]: definition }
  );
}

/* #__NO_SIDE_EFFECTS__ */
export function defineQueries<
  D extends Record<
    string,
    DefinitionInput<unknown, unknown> | InfiniteDefinitionInput<unknown, unknown>
  >,
>(namespace: string, definitions: D & OnlyDefinitionOptions<D>): QueryNamespace<D> {
  const entries = Object.entries(definitions).map(([name, input]) => {
    return [name, createDefinition(namespace, name, input)] as const;
  });

  // SAFETY: each key of `definitions` maps to the definition built from its value.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return Object.assign(Object.fromEntries(entries), {
    [NAMESPACE]: namespace,
  }) as QueryNamespace<D>;
}
