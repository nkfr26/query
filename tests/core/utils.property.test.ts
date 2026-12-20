import * as fc from "fast-check";
import type { JsonValue } from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import type { DefinitionState } from "../../src/core/types.ts";
import { hashKey, replaceEqualDeep } from "../../src/core/utils.ts";
import { isNode, ownEntries, parseJson, sameJson } from "../support/json.ts";

function definitionNamed(namespace: string, name: string): DefinitionState {
  return {
    namespace_: namespace,
    name_: name,
    fn_: () => {
      return 0;
    },
    staleTime_: undefined,
    gcTime_: undefined,
    behavior_: undefined,
  };
}

function reversed(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(reversed);
  }

  if (!isNode(value)) {
    return value;
  }

  return Object.fromEntries(
    ownEntries(value)
      .toReversed()
      .map(([key, item]) => {
        return [key, reversed(item)];
      })
  );
}

describe("the key of an entry, for any namespace, name, and JSON input", () => {
  it("names the namespace, the definition, and the input, so different entries never share it", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), fc.jsonValue(), (namespace, name, input) => {
        const decoded = parseJson(hashKey(definitionNamed(namespace, name), input));

        expect(sameJson(decoded, [namespace, name, input])).toBeTruthy();
      }),
      { numRuns: 2000 }
    );
  });

  it("does not depend on the order of object keys", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (input) => {
        const definition = definitionNamed("todos", "list");

        expect(hashKey(definition, reversed(input))).toBe(hashKey(definition, input));
      }),
      { numRuns: 2000 }
    );
  });

  it("leaves out an undefined input and undefined properties", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), fc.string(), (input, key) => {
        const definition = definitionNamed("todos", "list");

        const without = Object.fromEntries(
          Object.entries(input).filter(([name]) => {
            return name !== key;
          })
        );

        expect(hashKey(definition, undefined)).toBe(JSON.stringify(["todos", "list"]));
        expect(hashKey(definition, { ...input, [key]: undefined })).toBe(
          hashKey(definition, without)
        );
      }),
      { numRuns: 1000 }
    );
  });
});

type PlainValue =
  | null
  | boolean
  | number
  | string
  | readonly PlainValue[]
  | { readonly [key: string]: PlainValue };

function isPlainNode(
  value: PlainValue | undefined
): value is readonly PlainValue[] | { readonly [key: string]: PlainValue } {
  return value !== null && value !== undefined && typeof value === "object";
}

function isPlainArray(value: PlainValue): value is readonly PlainValue[] {
  return Array.isArray(value);
}

function ownPlainEntries(value: PlainValue): [string, PlainValue][] {
  if (!isPlainNode(value)) {
    return [];
  }

  if (isPlainArray(value)) {
    return value.map((item, index): [string, PlainValue] => {
      return [String(index), item];
    });
  }

  return Object.keys(value).flatMap((key): [string, PlainValue][] => {
    const item = value[key];

    return item === undefined ? [] : [[key, item]];
  });
}

function ownPlainValue(value: PlainValue, key: string): PlainValue | undefined {
  return ownPlainEntries(value).find(([name]) => {
    return name === key;
  })?.[1];
}

function samePlainValue(a: PlainValue, b: PlainValue): boolean {
  if (!isPlainNode(a) || !isPlainNode(b)) {
    return Object.is(a, b);
  }

  const entries = ownPlainEntries(a);

  return (
    Array.isArray(a) === Array.isArray(b) &&
    Object.getPrototypeOf(a) === Object.getPrototypeOf(b) &&
    entries.length === ownPlainEntries(b).length &&
    entries.every(([key, item]) => {
      const other = ownPlainValue(b, key);

      return other !== undefined && samePlainValue(item, other);
    })
  );
}

function clonePlainValue(value: PlainValue): PlainValue {
  if (!isPlainNode(value)) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(clonePlainValue);
  }

  const copy = Object.fromEntries(
    ownPlainEntries(value).map(([key, item]) => {
      return [key, clonePlainValue(item)];
    })
  );

  if (Object.getPrototypeOf(value) === null) {
    Object.setPrototypeOf(copy, null);
  }

  return copy;
}

const plainValue: fc.Arbitrary<PlainValue> = fc.letrec<{ value: PlainValue }>((tie) => {
  return {
    value: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      fc.constantFrom<PlainValue>(null, true, false, 0, -0, 1, Number.NaN, "a", "b"),
      fc.array(tie("value"), { maxLength: 3 }),
      fc
        .tuple(
          fc.boolean(),
          fc.uniqueArray(
            fc.tuple(
              fc.constantFrom("a", "b", "c", "__proto__", "constructor", "toString"),
              tie("value")
            ),
            {
              maxLength: 3,
              selector: ([key]) => {
                return key;
              },
            }
          )
        )
        .map(([nullProto, members]): PlainValue => {
          const object = Object.fromEntries(members);

          if (nullProto) {
            Object.setPrototypeOf(object, null);
          }

          return object;
        })
    ),
  };
}).value;

function reusedWhereEqual(
  previous: PlainValue | undefined,
  next: PlainValue,
  result: PlainValue
): boolean {
  if (previous !== undefined && samePlainValue(previous, next)) {
    return Object.is(result, previous) || !isPlainNode(result);
  }

  if (!isPlainNode(result) || result === next || previous === undefined) {
    return true;
  }

  return ownPlainEntries(next).every(([key, item]) => {
    const shared = ownPlainValue(result, key);

    return shared !== undefined && reusedWhereEqual(ownPlainValue(previous, key), item, shared);
  });
}

describe("structural sharing, for any plain data before and after", () => {
  it("gives data equal to the new data, prototypes and -0/NaN included", () => {
    fc.assert(
      fc.property(plainValue, plainValue, (previous, next) => {
        expect(samePlainValue(replaceEqualDeep(previous, next), next)).toBeTruthy();
      }),
      { numRuns: 2000 }
    );
  });

  it("keeps each part of the old data that equals the new data", () => {
    fc.assert(
      fc.property(plainValue, plainValue, (previous, next) => {
        expect(reusedWhereEqual(previous, next, replaceEqualDeep(previous, next))).toBeTruthy();
      }),
      { numRuns: 2000 }
    );
  });

  it("changes neither input, and gives the same result when shared again", () => {
    fc.assert(
      fc.property(plainValue, plainValue, (previous, next) => {
        const previousSnapshot = clonePlainValue(previous);
        const nextSnapshot = clonePlainValue(next);
        const result = replaceEqualDeep(previous, next);

        expect(samePlainValue(previous, previousSnapshot)).toBeTruthy();
        expect(samePlainValue(next, nextSnapshot)).toBeTruthy();
        expect(Object.is(replaceEqualDeep(result, next), result)).toBeTruthy();
      }),
      { numRuns: 2000 }
    );
  });
});
