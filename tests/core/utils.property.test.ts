import * as fc from "fast-check";
import type { JsonValue } from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import type { DefinitionState } from "../../src/core/types.ts";
import { hashKey, replaceEqualDeep } from "../../src/core/utils.ts";
import { isNode, ownEntries, ownValue, parseJson, sameJson } from "../support/json.ts";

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

// JSON text with keys that name properties of Object.prototype. JSON.parse makes each of them an
// own property, as a response body can.
const jsonText: fc.Arbitrary<string> = fc.letrec<{ value: string }>((tie) => {
  return {
    value: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      fc.constantFrom("null", "true", "false", "0", "-0", "1", '"a"', '"b"', "[]", "{}"),
      fc.array(tie("value"), { maxLength: 3 }).map((items) => {
        return `[${items.join(",")}]`;
      }),
      fc
        .uniqueArray(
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
        .map((members) => {
          return `{${members
            .map(([key, value]) => {
              return `"${key}":${value}`;
            })
            .join(",")}}`;
        })
    ),
  };
}).value;

const json = jsonText.map(parseJson);

function reusedWhereEqual(
  previous: JsonValue | undefined,
  next: JsonValue,
  result: JsonValue
): boolean {
  if (previous !== undefined && sameJson(previous, next)) {
    return result === previous || !isNode(result);
  }

  if (!isNode(result) || result === next || previous === undefined) {
    return true;
  }

  return ownEntries(next).every(([key, item]) => {
    const shared = ownValue(result, key);

    return shared !== undefined && reusedWhereEqual(ownValue(previous, key), item, shared);
  });
}

describe("structural sharing, for any JSON data before and after", () => {
  it("gives data equal to the new data, prototypes included", () => {
    fc.assert(
      fc.property(json, json, (previous, next) => {
        expect(sameJson(replaceEqualDeep(previous, next), next)).toBeTruthy();
      }),
      { numRuns: 2000 }
    );
  });

  it("keeps each part of the old data that equals the new data", () => {
    fc.assert(
      fc.property(json, json, (previous, next) => {
        expect(reusedWhereEqual(previous, next, replaceEqualDeep(previous, next))).toBeTruthy();
      }),
      { numRuns: 2000 }
    );
  });

  it("changes neither input, and gives the same result when shared again", () => {
    fc.assert(
      fc.property(jsonText, jsonText, (previousText, nextText) => {
        const previous = parseJson(previousText);
        const next = parseJson(nextText);
        const result = replaceEqualDeep(previous, next);

        expect(sameJson(previous, parseJson(previousText))).toBeTruthy();
        expect(sameJson(next, parseJson(nextText))).toBeTruthy();
        expect(replaceEqualDeep(result, next)).toBe(result);
      }),
      { numRuns: 2000 }
    );
  });
});
