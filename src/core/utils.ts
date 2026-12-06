import { describeScope } from "./describe-scope.ts";
import { ENTRY } from "./types.ts";
import type { DefinitionState, QueryEntry, QueryScope } from "./types.ts";

function hasObjectPrototype<V>(value: V): value is V & object {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function sortKeys<V>(_: string, value: V) {
  if (!hasObjectPrototype(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).toSorted(([a], [b]) => {
      return a < b ? -1 : 1;
    })
  );
}

export function hashKey<I>({ namespace, name }: DefinitionState<unknown, I>, input: I): string {
  return JSON.stringify(
    input === undefined ? [namespace, name] : [namespace, name, input],
    Object(input) === input ? sortKeys : undefined
  );
}

export function matchQuery(scope: QueryScope, entry: QueryEntry): boolean {
  if (ENTRY in scope) {
    return scope[ENTRY].key === entry[ENTRY].key;
  }

  const { namespace, definition } = describeScope(scope);
  const { namespace: entryNamespace, name } = entry[ENTRY].definition;

  return entryNamespace === namespace && (definition === undefined || name === definition);
}

const MAX_DEPTH = 500;

// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- structural sharing walks query data of any type
type PlainObject = Readonly<Record<string, unknown>>;

function isPlainArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value) && value.length === Object.keys(value).length;
}

function isPlainObject(value: unknown): value is PlainObject {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

export function replaceEqualDeep<T>(a: T | undefined, b: T, depth?: number): T;

// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- structural sharing walks query data of any type
export function replaceEqualDeep(a: unknown, b: unknown, depth = 0): unknown {
  if (a === b || depth > MAX_DEPTH) {
    return b;
  }

  if (isPlainArray(a) && isPlainArray(b)) {
    // oxlint-disable-next-line eslint/no-use-before-define -- replaceEqualArray recurses through replaceEqualDeep
    return replaceEqualArray(a, b, depth);
  }

  // oxlint-disable-next-line eslint/no-use-before-define -- replaceEqualObject recurses through replaceEqualDeep
  return isPlainObject(a) && isPlainObject(b) ? replaceEqualObject(a, b, depth) : b;
}

function replaceEqualArray(
  a: readonly unknown[],
  b: readonly unknown[],
  depth: number
): readonly unknown[] {
  let copy: unknown[] | undefined = a.length === b.length ? undefined : [];

  for (const [index, bItem] of b.entries()) {
    const value = replaceEqualDeep(a[index], bItem, depth + 1);

    if (copy === undefined && value !== a[index]) {
      copy = a.slice(0, index);
    }

    copy?.push(value);
  }

  return copy ?? a;
}

function replaceEqualObject(a: PlainObject, b: PlainObject, depth: number): PlainObject {
  const keys = Object.keys(b);
  let unchanged = keys.length === Object.keys(a).length;

  const values = keys.map((key) => {
    const owned = Object.hasOwn(a, key);
    const aItem = owned ? a[key] : undefined;
    const value = replaceEqualDeep(aItem, b[key], depth + 1);
    unchanged &&= owned && value === aItem;

    return value;
  });

  return unchanged
    ? a
    : Object.fromEntries(
        keys.map((key, index) => {
          return [key, values[index]];
        })
      );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the cache holds query data of any type
function deepFreeze(value: unknown, depth: number) {
  if (
    depth <= MAX_DEPTH &&
    (isPlainArray(value) || isPlainObject(value)) &&
    !Object.isFrozen(value)
  ) {
    Object.freeze(value);

    for (const item of Object.values(value)) {
      deepFreeze(item, depth + 1);
    }
  }
}

export function freezeInDevelopment<T>(value: T): T {
  if (process.env.NODE_ENV !== "production") {
    deepFreeze(value, 0);
  }

  return value;
}
