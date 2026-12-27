import { describeScope } from "./describe-scope.ts";
import { ENTRY } from "./types.ts";
import type { DefinitionState, QueryEntry, QueryScope } from "./types.ts";

export function noop(): void;
export function noop(): undefined;
export function noop() {
  // does nothing
}

function hasObjectPrototype(value: unknown): value is object {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function sortKeys(_: string, value: unknown) {
  if (!hasObjectPrototype(value)) {
    return value;
  }

  const entries = new Map(Object.entries(value));

  return Object.fromEntries(
    [...entries.keys()].toSorted().map((key) => {
      return [key, entries.get(key)];
    })
  );
}

export function hashKey<I>({ namespace_, name_ }: DefinitionState<unknown, I>, input: I): string {
  return JSON.stringify(
    input === undefined ? [namespace_, name_] : [namespace_, name_, input],
    Object(input) === input ? sortKeys : undefined
  );
}

export function matchQuery(scope: QueryScope, entry: QueryEntry): boolean {
  if (ENTRY in scope) {
    return scope[ENTRY].queryHash_ === entry[ENTRY].queryHash_;
  }

  const { namespace, definition } = describeScope(scope);
  const { namespace_, name_ } = entry[ENTRY].definition_;

  return namespace_ === namespace && (definition === undefined || name_ === definition);
}

const MAX_DEPTH = 500;

// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- structural sharing walks query data of any type
type PlainObject = Readonly<Record<string, unknown>>;

function isPlainArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value) && value.length === Object.keys(value).length;
}

function isPlainObject(value: unknown): value is PlainObject {
  const prototype: unknown =
    typeof value === "object" && value !== null ? Object.getPrototypeOf(value) : undefined;

  return prototype === Object.prototype || prototype === null;
}

type Replace = (a: unknown, b: unknown) => unknown;

function replaceEqualArray(
  a: readonly unknown[],
  b: readonly unknown[],
  replace: Replace
): readonly unknown[] {
  let copy: unknown[] | undefined = a.length === b.length ? undefined : [];

  for (const [index, bItem] of b.entries()) {
    const value = replace(a[index], bItem);

    if (copy === undefined && !Object.is(value, a[index])) {
      copy = a.slice(0, index);
    }

    copy?.push(value);
  }

  return copy ?? a;
}

function replaceEqualObject(a: PlainObject, b: PlainObject, replace: Replace): PlainObject {
  const prototype: unknown = Object.getPrototypeOf(b);
  const keys = Object.keys(b);
  let unchanged = Object.getPrototypeOf(a) === prototype && keys.length === Object.keys(a).length;

  const values = keys.map((key) => {
    const owned = Object.hasOwn(a, key);
    const aItem = owned ? a[key] : undefined;
    const value = replace(aItem, b[key]);
    unchanged &&= owned && Object.is(value, aItem);

    return value;
  });

  if (unchanged) {
    return a;
  }

  const copy = Object.fromEntries(
    keys.map((key, index) => {
      return [key, values[index]];
    })
  );

  if (prototype === null) {
    Object.setPrototypeOf(copy, null);
  }

  return copy;
}

export function replaceEqualDeep<T>(a: T | undefined, b: T, depth?: number): T;

export function replaceEqualDeep(a: unknown, b: unknown, depth = 0): unknown {
  if (Object.is(a, b) || depth > MAX_DEPTH) {
    return b;
  }

  const replace: Replace = (aItem, bItem) => {
    return replaceEqualDeep(aItem, bItem, depth + 1);
  };

  if (isPlainArray(a) && isPlainArray(b)) {
    return replaceEqualArray(a, b, replace);
  }

  return isPlainObject(a) && isPlainObject(b) ? replaceEqualObject(a, b, replace) : b;
}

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
