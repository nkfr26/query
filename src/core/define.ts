import { hashEntry } from "./key.ts";
import { DEFINITION, ENTRY, INTERNAL, NAMESPACE } from "./types.ts";
import type {
  DefinitionInput,
  DefinitionOptionKey,
  DefinitionOptions,
  DefinitionState,
  QueryEntry,
  QueryNamespace,
} from "./types.ts";

type OnlyDefinitionOptions<D> = {
  readonly [K in keyof D]: D[K] extends { fn: unknown }
    ? { readonly [P in keyof D[K]]: P extends DefinitionOptionKey ? D[K][P] : never }
    : D[K];
};

export function createEntry<T, I>(definition: DefinitionState<T, I>, input: I): QueryEntry<T, I> {
  const entry = { [ENTRY]: { definition, input, key: hashEntry(definition, input) } };

  return definition.staleTime === undefined ? entry : { ...entry, staleTime: definition.staleTime };
}

function createDefinition<T, I>(namespace: string, name: string, input: DefinitionInput<I, T>) {
  const options: DefinitionOptions<I, T> = "fn" in input ? input : { fn: input };

  const definition: DefinitionState<T, I> = {
    namespace,
    name,
    fn: options.fn,
    staleTime: options.staleTime,
    gcTime: options.gcTime,
    behavior: options[INTERNAL],
  };

  return Object.assign(
    (entryInput: I) => {
      return createEntry(definition, entryInput);
    },
    { [DEFINITION]: definition }
  );
}

/* #__NO_SIDE_EFFECTS__ */
export function defineQueries<D extends Record<string, DefinitionInput<unknown, unknown>>>(
  namespace: string,
  definitions: D & OnlyDefinitionOptions<D>
): QueryNamespace<D> {
  const entries = Object.entries(definitions).map(([name, input]) => {
    return [name, createDefinition(namespace, name, input)] as const;
  });

  // SAFETY: each key of `definitions` maps to the definition built from its value.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return Object.assign(Object.fromEntries(entries), {
    [NAMESPACE]: namespace,
  }) as QueryNamespace<D>;
}
