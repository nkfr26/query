import type { DefinitionState } from "./types.ts";

function isPlainObject<V>(value: V): value is V & object {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function sortKeys<V>(_: string, value: V) {
  if (!isPlainObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).toSorted(([a], [b]) => {
      return a < b ? -1 : 1;
    })
  );
}

export function hashEntry<I>({ namespace, name }: DefinitionState<unknown, I>, input: I): string {
  return JSON.stringify(
    input === undefined ? [namespace, name] : [namespace, name, input],
    sortKeys
  );
}
