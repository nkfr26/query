import type { JsonValue } from "fast-check";

type JsonNode = Exclude<JsonValue, boolean | number | string | null>;

export function parseJson(text: string): JsonValue {
  // SAFETY: JSON.parse builds nothing but JSON values.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return JSON.parse(text) as JsonValue;
}

export function isNode(value: JsonValue | undefined): value is JsonNode {
  return value !== null && value !== undefined && Object(value) === value;
}

export function ownEntries(value: JsonValue): [string, JsonValue][] {
  if (!isNode(value)) {
    return [];
  }

  return Object.keys(value).flatMap((key) => {
    // SAFETY: each own property of a JSON object or array holds a JSON value.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const item = Object.getOwnPropertyDescriptor(value, key)?.value as JsonValue | undefined;

    return item === undefined ? [] : [[key, item]];
  });
}

export function ownValue(value: JsonValue, key: string): JsonValue | undefined {
  return ownEntries(value).find(([name]) => {
    return name === key;
  })?.[1];
}

export function sameJson(a: JsonValue, b: JsonValue): boolean {
  if (!isNode(a) || !isNode(b)) {
    return a === b;
  }

  const entries = ownEntries(a);

  return (
    Array.isArray(a) === Array.isArray(b) &&
    Object.getPrototypeOf(a) === Object.getPrototypeOf(b) &&
    entries.length === ownEntries(b).length &&
    entries.every(([key, item]) => {
      const other = ownValue(b, key);

      return other !== undefined && sameJson(item, other);
    })
  );
}
