// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- structural sharing walks query data of any type
function isShareable(value: unknown): value is Readonly<Record<string, unknown>> {
  if (Array.isArray(value)) {
    return value.length === Object.keys(value).length;
  }

  if (typeof value !== "object" || value === null) {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- structural sharing walks query data of any type
function shareValue(previous: unknown, next: unknown): unknown {
  if (
    previous === next ||
    !isShareable(previous) ||
    !isShareable(next) ||
    Array.isArray(previous) !== Array.isArray(next)
  ) {
    return next;
  }

  const keys = Object.keys(next);

  const values = keys.map((key) => {
    return shareValue(previous[key], next[key]);
  });

  const unchanged =
    keys.length === Object.keys(previous).length &&
    keys.every((key, index) => {
      return Object.hasOwn(previous, key) && values[index] === previous[key];
    });

  if (unchanged) {
    return previous;
  }

  return Array.isArray(next)
    ? values
    : Object.fromEntries(
        keys.map((key, index) => {
          return [key, values[index]];
        })
      );
}

export function share<T>(previous: T | undefined, next: T): T {
  // SAFETY: shareValue returns `next`, or a value with the same structure built from `next` and the
  // parts of `previous` that are deeply equal to it.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return shareValue(previous, next) as T;
}
