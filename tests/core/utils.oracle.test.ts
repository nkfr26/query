/*
This oracle owns entry key hashing, scope matching, structural sharing, and development freezing
for cached query data, checked through `defineQueries` and `createQueryClient`. It owns those
functions in `src/core/utils.ts`.

```ts
client.set(q.item({ b: 2, a: 1 }), v);
client.get(q.item({ a: 1, b: 2 })); // → v: object key order and undefined properties do not change the key
client.invalidate(q.item);          // → invalidates every entry of q.item, keeps sibling definitions and namespaces
client.set(e, prev);
client.set(e, next);
client.get(e);                      // → equal to next (Object.is and prototype), reusing equal subtrees up to depth 500
// NODE_ENV !== "production" → plain objects and dense arrays up to depth 500 are frozen; already-frozen containers are skipped
```

Why is structural sharing not a JSON round trip? `replaceEqualDeep` preserves `-0`, `NaN`,
`null`-prototype objects, own `__proto__` properties, and non-plain instances such as `Date` or
sparse arrays, while reusing unchanged plain objects and dense arrays only up to depth 500.

Four parts decide every observation. Key hashing encodes `[namespace, name]` or
`[namespace, name, input]` with plain-object keys sorted at every depth, omitting `undefined`
inputs and `undefined` object properties. Scope matching compares entries by hashed key and
definition or namespace scopes by namespace and optional definition name. Structural sharing
recursively compares plain objects (matching prototype, own keys, and `Object.is` values) and
dense arrays (matching length and `Object.is` elements) up to depth 500, reusing `a` whenever a
subtree is unchanged and returning `b` otherwise. Development freezing freezes plain objects and
dense arrays recursively up to depth 500 when `NODE_ENV !== "production"`, stopping at values that
are already frozen.

The laws:

- Key. For every namespace, definition name, and input, two entries address the same cache slot if
  and only if they share namespace, definition name, and canonicalized input (object keys sorted,
  `undefined` input and `undefined` object properties omitted; non-plain values such as `Date` and
  arrays keep their order and JSON form).
- Scope. For every scope (entry, definition, namespace) and target entry, invalidating that scope
  marks the target entry stale if and only if the scope matches it.
- Sharing. For every pair of values `(a, b)`, writing `a` then `b` yields a value equal to `b`
  (`Object.is` at leaves, matching prototypes, own keys, and non-plain values), reuses every
  unchanged plain-object or dense-array subtree of `a` at depth 0..500, never reuses non-plain
  values, sparse arrays, mismatched prototypes, or subtrees deeper than 500, mutates neither input's
  contents, and is idempotent when `b` is written again.
- Freeze. For every value and `NODE_ENV`, writing to the cache freezes plain objects and dense
  arrays up to depth 500 when `NODE_ENV !== "production"`, leaves `Date`, sparse arrays, already-
  frozen subtrees' unfrozen children, and depth > 500 unfrozen, and freezes nothing when `NODE_ENV
  === "production"`.

How the oracle knows: each law builds values from a pure descriptor AST (`ValueSpec`), computes the
expected key equality, scope match, sharing/reuse tree, or frozen-path map directly from the
specification, and compares against what `defineQueries` and `createQueryClient` return.

Limits: inputs to `hashKey` use JSON-compatible values plus `undefined`, `null`-prototype objects,
and `Date`; structural sharing tests plain objects, dense and sparse arrays, `Date`, and
primitives.
*/

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";
import { vi } from "vite-plus/test";

import { defineQueries } from "../../src/index.ts";
import type { QueryEntry, QueryScope } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

interface RuntimeObject {
  readonly [key: string]: RuntimeValue;
}

type RuntimeValue =
  | null
  | undefined
  | boolean
  | number
  | string
  | Date
  | readonly RuntimeValue[]
  | RuntimeObject;

type LeafSpec =
  | { readonly kind: "null" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "num"; readonly value: 0 | "neg0" | 1 | 2 | "nan" }
  | { readonly kind: "str"; readonly value: string }
  | { readonly kind: "date"; readonly time: number };

type ValueSpec =
  | LeafSpec
  | { readonly kind: "array"; readonly items: readonly ValueSpec[]; readonly sparse: boolean }
  | {
      readonly kind: "object";
      readonly nullProto: boolean;
      readonly entries: readonly (readonly [string, ValueSpec])[];
    }
  | {
      readonly kind: "deep";
      readonly container: "array" | "object";
      readonly depth: number;
      readonly leaf: 1 | 2;
    };

type NonUndefValueSpec = ValueSpec;

type InputSpec =
  | { readonly kind: "undef" }
  | { readonly kind: "null" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "num"; readonly value: 0 | 1 | 2 }
  | { readonly kind: "str"; readonly value: string }
  | { readonly kind: "date"; readonly time: number }
  | { readonly kind: "array"; readonly items: readonly InputSpec[] }
  | {
      readonly kind: "object";
      readonly nullProto: boolean;
      readonly entries: readonly (readonly [string, InputSpec])[];
    };

const LEAF_NUMS = [0, "neg0", 1, 2, "nan"] as const;
const OBJECT_KEYS = ["a", "b", "c", "__proto__", "constructor", "toString"] as const;
const MAX_DEPTH = 500;

function observed(trace: readonly Observation[], checkpoint: string) {
  return trace.find((entry) => {
    return entry.checkpoint === checkpoint;
  })?.value;
}

const nonUndefValueArb: fc.Arbitrary<NonUndefValueSpec> = fc.letrec<{ value: NonUndefValueSpec }>(
  (tie) => {
    return {
      value: fc.oneof(
        { depthSize: "small", withCrossShrink: true },
        fc.record({ kind: fc.constant("null" as const) }),
        fc.record({ kind: fc.constant("bool" as const), value: fc.boolean() }),
        fc.record({ kind: fc.constant("num" as const), value: fc.constantFrom(...LEAF_NUMS) }),
        fc.record({ kind: fc.constant("str" as const), value: fc.constantFrom("a", "b", "") }),
        fc.record({ kind: fc.constant("date" as const), time: fc.constantFrom(1, 2) }),
        fc.record({
          kind: fc.constant("array" as const),
          items: fc.array(tie("value"), { maxLength: 3 }),
          sparse: fc.boolean(),
        }),
        fc.record({
          kind: fc.constant("object" as const),
          nullProto: fc.boolean(),
          entries: fc.uniqueArray(fc.tuple(fc.constantFrom(...OBJECT_KEYS), tie("value")), {
            maxLength: 3,
            selector: ([key]) => {
              return key;
            },
          }),
        })
      ),
    };
  }
).value;

const sharingValueArb: fc.Arbitrary<NonUndefValueSpec> = fc.oneof(
  { weight: 10, arbitrary: nonUndefValueArb },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("deep" as const),
      container: fc.constantFrom("array" as const, "object" as const),
      depth: fc.constantFrom(499, 500, 501, 2000),
      leaf: fc.constantFrom(1 as const, 2 as const),
    }),
  }
);

const inputSpecArb: fc.Arbitrary<InputSpec> = fc.letrec<{ value: InputSpec }>((tie) => {
  return {
    value: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      fc.record({ kind: fc.constant("undef" as const) }),
      fc.record({ kind: fc.constant("null" as const) }),
      fc.record({ kind: fc.constant("bool" as const), value: fc.boolean() }),
      fc.record({
        kind: fc.constant("num" as const),
        value: fc.constantFrom(0 as const, 1 as const, 2 as const),
      }),
      fc.record({ kind: fc.constant("str" as const), value: fc.constantFrom("", "a", "b") }),
      fc.record({ kind: fc.constant("date" as const), time: fc.constantFrom(1, 2) }),
      fc.record({
        kind: fc.constant("array" as const),
        items: fc.array(tie("value"), { maxLength: 3 }),
      }),
      fc.record({
        kind: fc.constant("object" as const),
        nullProto: fc.boolean(),
        entries: fc.uniqueArray(
          fc.tuple(fc.constantFrom("a", "b", "c", "__proto__"), tie("value")),
          {
            maxLength: 3,
            selector: ([key]) => {
              return key;
            },
          }
        ),
      })
    ),
  };
}).value;

function materializeLeaf(spec: LeafSpec | { readonly kind: "undef" }): RuntimeValue {
  if (spec.kind === "null") {
    return null;
  }

  if (spec.kind === "undef") {
    return undefined;
  }

  if (spec.kind === "bool" || spec.kind === "str") {
    return spec.value;
  }

  if (spec.kind === "date") {
    return new Date(spec.time);
  }

  if (spec.value === "nan") {
    return Number.NaN;
  }

  return spec.value === "neg0" ? -0 : spec.value;
}

function materialize(spec: ValueSpec | InputSpec): RuntimeValue {
  if (spec.kind === "deep") {
    let current: RuntimeValue = { v: spec.leaf };

    for (let level = 0; level < spec.depth; level += 1) {
      current = spec.container === "array" ? [current] : { k: current };
    }

    return current;
  }

  if (spec.kind === "array") {
    const items = spec.items.map(materialize);

    if ("sparse" in spec && spec.sparse && items.length > 0) {
      const sparse: RuntimeValue[] = [];
      sparse.length = items.length;

      for (let index = 1; index < items.length; index += 1) {
        sparse[index] = items[index];
      }

      return sparse;
    }

    return items;
  }

  if (spec.kind === "object") {
    const object: RuntimeObject = Object.fromEntries(
      spec.entries.map(([key, item]) => {
        return [key, materialize(item)];
      })
    );

    if (spec.nullProto) {
      Object.setPrototypeOf(object, null);
    }

    return object;
  }

  return materializeLeaf(spec);
}

function canonicalInput(spec: InputSpec): string {
  if (spec.kind === "undef" || spec.kind === "null") {
    return "null";
  }

  if (spec.kind === "bool" || spec.kind === "num" || spec.kind === "str") {
    return JSON.stringify(spec.value);
  }

  if (spec.kind === "date") {
    return JSON.stringify(new Date(spec.time).toJSON());
  }

  if (spec.kind === "array") {
    return `[${spec.items.map(canonicalInput).join(",")}]`;
  }

  const kept = spec.entries
    .filter(([, item]) => {
      return item.kind !== "undef";
    })
    .toSorted(([a], [b]) => {
      return a < b ? -1 : 1;
    })
    .map(([key, item]) => {
      return `${JSON.stringify(key)}:${canonicalInput(item)}`;
    });

  return `{${kept.join(",")}}`;
}

function canonicalKey(namespace: string, name: string, input: InputSpec): string {
  if (input.kind === "undef") {
    return `[${JSON.stringify(namespace)},${JSON.stringify(name)}]`;
  }

  return `[${JSON.stringify(namespace)},${JSON.stringify(name)},${canonicalInput(input)}]`;
}

function makeKeyQueries(ns: "ns1" | "ns2") {
  return defineQueries(ns, {
    q1: (input: RuntimeValue) => {
      return input;
    },
    q2: (input: RuntimeValue) => {
      return input;
    },
  });
}

function makeScopeQueries(ns: "ns1" | "ns2", onFetch: () => void) {
  return defineQueries(ns, {
    q1: {
      staleTime: Number.POSITIVE_INFINITY,
      fn: (id: number) => {
        onFetch();

        return id;
      },
    },
    q2: {
      staleTime: Number.POSITIVE_INFINITY,
      fn: (id: number) => {
        onFetch();

        return id;
      },
    },
  });
}

interface KeyHistory {
  readonly nsA: "ns1" | "ns2";
  readonly nameA: "q1" | "q2";
  readonly inputA: InputSpec;
  readonly nsB: "ns1" | "ns2";
  readonly nameB: "q1" | "q2";
  readonly inputB: InputSpec;
}

const KEY_STATES = [
  "same key with reordered object keys",
  "same key with undefined property omitted",
  "undefined input omitted",
  "different namespace",
  "different definition",
  "non-plain input preserved",
] as const;

type KeyState = (typeof KEY_STATES)[number];

function keyReach(history: KeyHistory): KeyState[] {
  const states: KeyState[] = [];

  const same =
    canonicalKey(history.nsA, history.nameA, history.inputA) ===
    canonicalKey(history.nsB, history.nameB, history.inputB);

  if (history.nsA !== history.nsB) {
    states.push("different namespace");
  }

  if (history.nameA !== history.nameB) {
    states.push("different definition");
  }

  if (history.inputA.kind === "undef" && history.inputB.kind === "undef" && same) {
    states.push("undefined input omitted");
  }

  if (
    same &&
    history.inputA.kind === "object" &&
    history.inputB.kind === "object" &&
    history.inputA.entries.length === history.inputB.entries.length &&
    history.inputA.entries.some(([key], index) => {
      return history.inputB.kind === "object" && history.inputB.entries[index]?.[0] !== key;
    })
  ) {
    states.push("same key with reordered object keys");
  }

  if (
    same &&
    history.inputA.kind === "object" &&
    history.inputB.kind === "object" &&
    (history.inputA.entries.some(([, item]) => {
      return item.kind === "undef";
    }) ||
      history.inputB.entries.some(([, item]) => {
        return item.kind === "undef";
      }))
  ) {
    states.push("same key with undefined property omitted");
  }

  if (history.inputA.kind === "date" || history.inputB.kind === "date") {
    states.push("non-plain input preserved");
  }

  return states;
}

const keyHistoryArb: fc.Arbitrary<KeyHistory> = fc.record({
  nsA: fc.constantFrom("ns1" as const, "ns2" as const),
  nameA: fc.constantFrom("q1" as const, "q2" as const),
  inputA: inputSpecArb,
  nsB: fc.constantFrom("ns1" as const, "ns2" as const),
  nameB: fc.constantFrom("q1" as const, "q2" as const),
  inputB: inputSpecArb,
});

const KEY_LAW = "utils/key";

oracleProperty({
  id: KEY_LAW,
  law: {
    statement:
      "For every pair of entries, they share a cache slot if and only if they have the same namespace, definition name, and canonicalized input (plain-object keys sorted at every depth, undefined input and undefined object properties omitted).",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-04: entries with equal input are the same entry, whatever the order of its properties. The key is a JSON string, because the server and the browser must make the same one.",
    limits:
      "Inputs cover JSON primitives, undefined, arrays, plain and null-prototype objects, and Date.",
  },
  histories: {
    arbitrary: keyHistoryArb,
    runs: 120,
    fixedSeeds: [20_261_221],
    states: KEY_STATES,
    constructed: [
      {
        name: "reordered three-key object matches",
        enters: ["same key with reordered object keys"],
        build: (): KeyHistory => {
          return {
            nsA: "ns1",
            nameA: "q1",
            inputA: {
              kind: "object",
              nullProto: false,
              entries: [
                ["c", { kind: "num", value: 1 }],
                ["a", { kind: "num", value: 2 }],
                ["b", { kind: "num", value: 0 }],
              ],
            },
            nsB: "ns1",
            nameB: "q1",
            inputB: {
              kind: "object",
              nullProto: true,
              entries: [
                ["b", { kind: "num", value: 0 }],
                ["c", { kind: "num", value: 1 }],
                ["a", { kind: "num", value: 2 }],
              ],
            },
          };
        },
      },
      {
        name: "undefined property omitted matches object without that key",
        enters: ["same key with undefined property omitted"],
        build: (): KeyHistory => {
          return {
            nsA: "ns1",
            nameA: "q1",
            inputA: {
              kind: "object",
              nullProto: false,
              entries: [
                ["a", { kind: "num", value: 1 }],
                ["b", { kind: "undef" }],
              ],
            },
            nsB: "ns1",
            nameB: "q1",
            inputB: {
              kind: "object",
              nullProto: false,
              entries: [["a", { kind: "num", value: 1 }]],
            },
          };
        },
      },
      {
        name: "undefined input omits third tuple slot",
        enters: ["undefined input omitted"],
        build: (): KeyHistory => {
          return {
            nsA: "ns1",
            nameA: "q1",
            inputA: { kind: "undef" },
            nsB: "ns1",
            nameB: "q1",
            inputB: { kind: "undef" },
          };
        },
      },
      {
        name: "different namespaces isolate entries",
        enters: ["different namespace"],
        build: (): KeyHistory => {
          return {
            nsA: "ns1",
            nameA: "q1",
            inputA: { kind: "num", value: 1 },
            nsB: "ns2",
            nameB: "q1",
            inputB: { kind: "num", value: 1 },
          };
        },
      },
      {
        name: "different definitions isolate entries",
        enters: ["different definition"],
        build: (): KeyHistory => {
          return {
            nsA: "ns1",
            nameA: "q1",
            inputA: { kind: "num", value: 1 },
            nsB: "ns1",
            nameB: "q2",
            inputB: { kind: "num", value: 1 },
          };
        },
      },
      {
        name: "Date inputs keep distinct timestamps",
        enters: ["non-plain input preserved"],
        build: (): KeyHistory => {
          return {
            nsA: "ns1",
            nameA: "q1",
            inputA: { kind: "date", time: 1 },
            nsB: "ns1",
            nameB: "q1",
            inputB: { kind: "date", time: 2 },
          };
        },
      },
    ],
  },
  model: (history) => {
    return {
      threw: false,
      sameSlot:
        canonicalKey(history.nsA, history.nameA, history.inputA) ===
        canonicalKey(history.nsB, history.nameB, history.inputB),
      reach: keyReach(history),
    };
  },
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: (history, observe) => {
    try {
      const client = createTestClient();
      const qA = makeKeyQueries(history.nsA)[history.nameA];
      const qB = makeKeyQueries(history.nsB)[history.nameB];
      const entryA = qA(materialize(history.inputA));
      const entryB = qB(materialize(history.inputB));
      client.set(entryA, "marker");
      observe("result", { threw: false, sameSlot: client.get(entryB) === "marker" });
    } catch {
      observe("result", { threw: true, sameSlot: false });
    }
  },
  check: (_history, trace, expected): Verdict => {
    return (
      differs("result", KEY_LAW, observed(trace, "result"), {
        threw: expected.threw,
        sameSlot: expected.sameSlot,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "reordered object keys miss the cached slot",
      law: KEY_LAW,
      history: { constructed: "reordered three-key object matches" },
      corrupt: (trace) => {
        return trace.map((entry) => {
          return entry.checkpoint === "result"
            ? { ...entry, value: { threw: false, sameSlot: false } }
            : entry;
        });
      },
    },
  ],
  owns: ["src/core/utils.ts#hashKey"],
});

interface ScopeHistory {
  readonly scopeKind: "entry" | "definition" | "namespace";
  readonly scopeNs: "ns1" | "ns2";
  readonly scopeDef: "q1" | "q2";
  readonly scopeInput: 1 | 2;
  readonly targetNs: "ns1" | "ns2";
  readonly targetDef: "q1" | "q2";
  readonly targetInput: 1 | 2;
}

const SCOPE_STATES = [
  "entry matches",
  "entry misses",
  "definition matches",
  "definition misses",
  "namespace matches",
  "namespace misses",
] as const;

type ScopeState = (typeof SCOPE_STATES)[number];

function scopeMatches(history: ScopeHistory): boolean {
  if (history.scopeKind === "namespace") {
    return history.scopeNs === history.targetNs;
  }

  if (history.scopeKind === "definition") {
    return history.scopeNs === history.targetNs && history.scopeDef === history.targetDef;
  }

  return (
    history.scopeNs === history.targetNs &&
    history.scopeDef === history.targetDef &&
    history.scopeInput === history.targetInput
  );
}

function scopeReach(history: ScopeHistory): ScopeState[] {
  const matched = scopeMatches(history);

  if (history.scopeKind === "entry") {
    return [matched ? "entry matches" : "entry misses"];
  }

  if (history.scopeKind === "definition") {
    return [matched ? "definition matches" : "definition misses"];
  }

  return [matched ? "namespace matches" : "namespace misses"];
}

const scopeHistoryArb: fc.Arbitrary<ScopeHistory> = fc.record({
  scopeKind: fc.constantFrom("entry" as const, "definition" as const, "namespace" as const),
  scopeNs: fc.constantFrom("ns1" as const, "ns2" as const),
  scopeDef: fc.constantFrom("q1" as const, "q2" as const),
  scopeInput: fc.constantFrom(1 as const, 2 as const),
  targetNs: fc.constantFrom("ns1" as const, "ns2" as const),
  targetDef: fc.constantFrom("q1" as const, "q2" as const),
  targetInput: fc.constantFrom(1 as const, 2 as const),
});

const SCOPE_LAW = "utils/scope";

oracleProperty({
  id: SCOPE_LAW,
  law: {
    statement:
      "For every entry, definition, or namespace scope, client.invalidate(scope) invalidates a cached entry if and only if the entry belongs to that scope.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-04: a scope is a namespace, a definition, or an entry, and matches every entry under it.",
    limits: "Two namespaces, two definitions per namespace, and two numeric inputs.",
  },
  histories: {
    arbitrary: scopeHistoryArb,
    runs: 80,
    fixedSeeds: [20_261_221],
    states: SCOPE_STATES,
    constructed: [
      {
        name: "entry scope removes matching entry",
        enters: ["entry matches"],
        build: (): ScopeHistory => {
          return {
            scopeKind: "entry",
            scopeNs: "ns1",
            scopeDef: "q1",
            scopeInput: 1,
            targetNs: "ns1",
            targetDef: "q1",
            targetInput: 1,
          };
        },
      },
      {
        name: "entry scope leaves different input",
        enters: ["entry misses"],
        build: (): ScopeHistory => {
          return {
            scopeKind: "entry",
            scopeNs: "ns1",
            scopeDef: "q1",
            scopeInput: 1,
            targetNs: "ns1",
            targetDef: "q1",
            targetInput: 2,
          };
        },
      },
      {
        name: "definition scope removes entry with another input",
        enters: ["definition matches"],
        build: (): ScopeHistory => {
          return {
            scopeKind: "definition",
            scopeNs: "ns1",
            scopeDef: "q1",
            scopeInput: 1,
            targetNs: "ns1",
            targetDef: "q1",
            targetInput: 2,
          };
        },
      },
      {
        name: "definition scope leaves sibling definition",
        enters: ["definition misses"],
        build: (): ScopeHistory => {
          return {
            scopeKind: "definition",
            scopeNs: "ns1",
            scopeDef: "q1",
            scopeInput: 1,
            targetNs: "ns1",
            targetDef: "q2",
            targetInput: 1,
          };
        },
      },
      {
        name: "namespace scope removes sibling definition in same namespace",
        enters: ["namespace matches"],
        build: (): ScopeHistory => {
          return {
            scopeKind: "namespace",
            scopeNs: "ns1",
            scopeDef: "q1",
            scopeInput: 1,
            targetNs: "ns1",
            targetDef: "q2",
            targetInput: 2,
          };
        },
      },
      {
        name: "namespace scope leaves another namespace",
        enters: ["namespace misses"],
        build: (): ScopeHistory => {
          return {
            scopeKind: "namespace",
            scopeNs: "ns1",
            scopeDef: "q1",
            scopeInput: 1,
            targetNs: "ns2",
            targetDef: "q1",
            targetInput: 1,
          };
        },
      },
    ],
  },
  model: (history) => {
    return { invalidated: scopeMatches(history), reach: scopeReach(history) };
  },
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: async (history, observe) => {
    let fetched = false;
    const client = createTestClient();

    const onFetch = () => {
      fetched = true;
    };

    const namespaces = {
      ns1: makeScopeQueries("ns1", onFetch),
      ns2: makeScopeQueries("ns2", onFetch),
    };

    const target: QueryEntry<number, number> = namespaces[history.targetNs][history.targetDef](
      history.targetInput
    );

    let scope: QueryScope;

    if (history.scopeKind === "namespace") {
      scope = namespaces[history.scopeNs];
    } else if (history.scopeKind === "definition") {
      scope = namespaces[history.scopeNs][history.scopeDef];
    } else {
      scope = namespaces[history.scopeNs][history.scopeDef](history.scopeInput);
    }

    client.set(target, 42);
    await client.invalidate(scope);
    await client.query(target);
    observe("invalidated", fetched);
  },
  check: (_history, trace, expected): Verdict => {
    return (
      differs("invalidated", SCOPE_LAW, observed(trace, "invalidated"), expected.invalidated) ??
      pass
    );
  },
  calibrations: [
    {
      name: "definition scope invalidates a sibling definition",
      law: SCOPE_LAW,
      history: { constructed: "definition scope leaves sibling definition" },
      corrupt: (trace) => {
        return trace.map((entry) => {
          return entry.checkpoint === "invalidated" ? { ...entry, value: true } : entry;
        });
      },
    },
  ],
  owns: ["src/core/utils.ts#matchQuery"],
});

interface SharingHistory {
  readonly previous: NonUndefValueSpec;
  readonly next: NonUndefValueSpec;
  readonly sameRef: boolean;
}

const SHARING_STATES = [
  "equal container reused",
  "same reference short-circuits",
  "partial reuse in object",
  "partial reuse in array",
  "prototype mismatch replaced",
  "null prototype changed preserves null prototype",
  "-0 and +0 distinguished",
  "NaN container reused",
  "Date not reused",
  "sparse array not reused",
  "depth 500 reused",
  "depth 501 not reused",
  "deep object 500 reused",
  "deep object 501 not reused",
  "very deep value safe",
] as const;

type SharingState = (typeof SHARING_STATES)[number];

function isRuntimeArray(value: RuntimeValue): value is readonly RuntimeValue[] {
  return Array.isArray(value);
}

function isDenseArray(value: RuntimeValue): value is readonly RuntimeValue[] {
  return isRuntimeArray(value) && value.length === Object.keys(value).length;
}

function isPlainRecord(value: RuntimeValue): value is RuntimeObject {
  if (
    value === null ||
    value === undefined ||
    Object(value) !== value ||
    Array.isArray(value) ||
    value instanceof Date
  ) {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

function sameRuntimeValue(a: RuntimeValue, b: RuntimeValue, depth = 0): boolean {
  if (Object.is(a, b)) {
    return true;
  }

  if (depth > MAX_DEPTH + 10) {
    return true;
  }

  if (a instanceof Date && b instanceof Date) {
    return Object.is(a.getTime(), b.getTime());
  }

  if (isRuntimeArray(a) && isRuntimeArray(b)) {
    return (
      a.length === b.length &&
      a.every((item, index) => {
        return (
          Object.hasOwn(a, index) === Object.hasOwn(b, index) &&
          (!Object.hasOwn(a, index) || sameRuntimeValue(item, b[index], depth + 1))
        );
      })
    );
  }

  if (!isPlainRecord(a) || !isPlainRecord(b)) {
    return false;
  }

  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) {
    return false;
  }

  const aKeys = Object.keys(a);

  return (
    aKeys.length === Object.keys(b).length &&
    aKeys.every((key) => {
      return Object.hasOwn(b, key) && sameRuntimeValue(a[key], b[key], depth + 1);
    })
  );
}

function isShareableEqual(a: RuntimeValue, b: RuntimeValue, depth = 0): boolean {
  if (Object.is(a, b)) {
    return true;
  }

  if (depth > MAX_DEPTH) {
    return false;
  }

  if (isDenseArray(a) && isDenseArray(b)) {
    return (
      a.length === b.length &&
      a.every((item, index) => {
        return isShareableEqual(item, b[index], depth + 1);
      })
    );
  }

  if (!isPlainRecord(a) || !isPlainRecord(b)) {
    return false;
  }

  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) {
    return false;
  }

  const aKeys = Object.keys(a);

  return (
    aKeys.length === Object.keys(b).length &&
    aKeys.every((key) => {
      return Object.hasOwn(b, key) && isShareableEqual(a[key], b[key], depth + 1);
    })
  );
}

function checkShallowSharing(
  a: RuntimeValue,
  b: RuntimeValue,
  result: RuntimeValue,
  depth: number
): readonly string[] | undefined {
  if (depth > MAX_DEPTH) {
    return Object.is(result, b) ? [] : [`depth ${depth}: did not return next past MAX_DEPTH`];
  }

  if (!sameRuntimeValue(result, b, depth)) {
    return [`depth ${depth}: value differs from next`];
  }

  const bothArrays = isDenseArray(a) && isDenseArray(b);
  const bothObjects = isPlainRecord(a) && isPlainRecord(b);

  if (!bothArrays && !bothObjects) {
    return Object(b) === b && Object.is(result, a)
      ? [`depth ${depth}: non-plain container reused`]
      : [];
  }

  if (isShareableEqual(a, b, depth)) {
    return Object.is(result, a) ? [] : [`depth ${depth}: equal plain container not reused`];
  }

  return undefined;
}

function checkSharingNode(
  a: RuntimeValue,
  b: RuntimeValue,
  result: RuntimeValue,
  depth: number
): readonly string[] {
  const shallow = checkShallowSharing(a, b, result, depth);

  if (shallow !== undefined) {
    return shallow;
  }

  const bothArrays = isDenseArray(a) && isDenseArray(b);
  const bothObjects = isPlainRecord(a) && isPlainRecord(b);
  const sameProto = bothArrays || Object.getPrototypeOf(a) === Object.getPrototypeOf(b);

  const issues: string[] =
    !sameProto && Object.is(result, a) ? [`depth ${depth}: mismatched prototype reused`] : [];

  if (bothArrays && isDenseArray(result)) {
    for (let index = 0; index < b.length; index += 1) {
      issues.push(...checkSharingNode(a[index], b[index], result[index], depth + 1));
    }
  } else if (bothObjects && isPlainRecord(result)) {
    for (const key of Object.keys(b)) {
      const aChild = Object.hasOwn(a, key) ? a[key] : undefined;
      const rChild = Object.hasOwn(result, key) ? result[key] : undefined;
      issues.push(...checkSharingNode(aChild, b[key], rChild, depth + 1));
    }
  }

  return issues;
}

function samePrimitiveSpec(a: NonUndefValueSpec, b: NonUndefValueSpec): boolean {
  if (a.kind === "null" && b.kind === "null") {
    return true;
  }

  if (a.kind === "bool" && b.kind === "bool") {
    return a.value === b.value;
  }

  if (a.kind === "num" && b.kind === "num") {
    return Object.is(a.value, b.value);
  }

  if (a.kind === "str" && b.kind === "str") {
    return a.value === b.value;
  }

  if (a.kind === "date" && b.kind === "date") {
    return a.time === b.time;
  }

  return (
    a.kind === "deep" &&
    b.kind === "deep" &&
    a.container === b.container &&
    a.depth === b.depth &&
    a.leaf === b.leaf
  );
}

function sameSpec(a: NonUndefValueSpec, b: NonUndefValueSpec): boolean {
  if (a.kind !== b.kind) {
    return false;
  }

  if (a.kind === "array" && b.kind === "array") {
    return (
      a.sparse === b.sparse &&
      a.items.length === b.items.length &&
      a.items.every((item, index) => {
        const other = b.items[index];

        return other !== undefined && sameSpec(item, other);
      })
    );
  }

  if (a.kind === "object" && b.kind === "object") {
    return (
      a.nullProto === b.nullProto &&
      a.entries.length === b.entries.length &&
      a.entries.every(([key, item]) => {
        const other = b.entries.find(([name]) => {
          return name === key;
        });

        return other !== undefined && sameSpec(item, other[1]);
      })
    );
  }

  return samePrimitiveSpec(a, b);
}

function hasZeroSignDiff(a: NonUndefValueSpec, b: NonUndefValueSpec): boolean {
  if (a.kind === "num" && b.kind === "num") {
    return (a.value === 0 && b.value === "neg0") || (a.value === "neg0" && b.value === 0);
  }

  if (a.kind === "array" && b.kind === "array") {
    return a.items.some((item, index) => {
      const other = b.items[index];

      return other !== undefined && hasZeroSignDiff(item, other);
    });
  }

  if (a.kind === "object" && b.kind === "object") {
    return a.entries.some(([key, item]) => {
      const other = b.entries.find(([name]) => {
        return name === key;
      });

      return other !== undefined && hasZeroSignDiff(item, other[1]);
    });
  }

  return false;
}

function hasNanLeaf(spec: NonUndefValueSpec): boolean {
  if (spec.kind === "num") {
    return spec.value === "nan";
  }

  if (spec.kind === "array") {
    return spec.items.some(hasNanLeaf);
  }

  if (spec.kind === "object") {
    return spec.entries.some(([, item]) => {
      return hasNanLeaf(item);
    });
  }

  return false;
}

function isReusableSpec(spec: NonUndefValueSpec): boolean {
  return spec.kind === "object" || (spec.kind === "array" && !spec.sparse);
}

function objectSharingReach(
  previous: Extract<NonUndefValueSpec, { readonly kind: "object" }>,
  next: Extract<NonUndefValueSpec, { readonly kind: "object" }>,
  states: SharingState[]
) {
  if (previous.nullProto !== next.nullProto) {
    states.push("prototype mismatch replaced");
  }

  if (previous.nullProto && next.nullProto && !sameSpec(previous, next)) {
    states.push("null prototype changed preserves null prototype");
  }

  const partial =
    !sameSpec(previous, next) &&
    previous.entries.some(([key, item]) => {
      const other = next.entries.find(([name]) => {
        return name === key;
      });

      return other !== undefined && isReusableSpec(item) && sameSpec(item, other[1]);
    });

  if (partial) {
    states.push("partial reuse in object");
  }
}

function arraySharingReach(
  previous: Extract<NonUndefValueSpec, { readonly kind: "array" }>,
  next: Extract<NonUndefValueSpec, { readonly kind: "array" }>,
  states: SharingState[]
) {
  if ((previous.sparse && previous.items.length > 0) || (next.sparse && next.items.length > 0)) {
    states.push("sparse array not reused");
  }

  const partial =
    !previous.sparse &&
    !next.sparse &&
    !sameSpec(previous, next) &&
    previous.items.some((item, index) => {
      const other = next.items[index];

      return other !== undefined && isReusableSpec(item) && sameSpec(item, other);
    });

  if (partial) {
    states.push("partial reuse in array");
  }
}

function deepSharingReach(
  previous: NonUndefValueSpec,
  next: NonUndefValueSpec,
  states: SharingState[]
) {
  if (
    previous.kind !== "deep" ||
    next.kind !== "deep" ||
    previous.container !== next.container ||
    previous.depth !== next.depth ||
    previous.leaf !== next.leaf
  ) {
    return;
  }

  if (previous.container === "object") {
    if (previous.depth === 500) {
      states.push("deep object 500 reused");
    } else if (previous.depth === 501) {
      states.push("deep object 501 not reused");
    }
  } else if (previous.depth === 500) {
    states.push("depth 500 reused");
  } else if (previous.depth === 501) {
    states.push("depth 501 not reused");
  } else if (previous.depth === 2000) {
    states.push("very deep value safe");
  }
}

function sharingReach(history: SharingHistory): SharingState[] {
  const states: SharingState[] = [];
  const { previous, next } = history;

  if (history.sameRef) {
    states.push("same reference short-circuits");
  }

  if (sameSpec(previous, next) && isReusableSpec(previous)) {
    states.push("equal container reused");

    if (hasNanLeaf(previous)) {
      states.push("NaN container reused");
    }
  }

  if (previous.kind === "object" && next.kind === "object") {
    objectSharingReach(previous, next, states);
  }

  if (previous.kind === "array" && next.kind === "array") {
    arraySharingReach(previous, next, states);
  }

  if (hasZeroSignDiff(previous, next)) {
    states.push("-0 and +0 distinguished");
  }

  if (previous.kind === "date" && next.kind === "date" && previous.time === next.time) {
    states.push("Date not reused");
  }

  deepSharingReach(previous, next, states);

  return states;
}

const sharingHistoryArb: fc.Arbitrary<SharingHistory> = fc.record({
  previous: sharingValueArb,
  next: sharingValueArb,
  sameRef: fc.boolean(),
});

const SHARING_LAW = "utils/sharing";

const sharingQueries = defineQueries("utils-sharing", {
  item: (): RuntimeValue => {
    return null;
  },
});

oracleProperty({
  id: SHARING_LAW,
  law: {
    statement:
      "For every pair of values (a, b), setting a then b stores a value equal to b (Object.is at leaves and matching prototypes), short-circuits without walking properties when b is Object.is-equal to a, reuses every unchanged plain object and dense array from a at depths 0..500, never reuses Date, sparse arrays, mismatched prototypes, or subtrees past depth 500, and is idempotent on a repeated write.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-07: unchanged parts of new data keep their objects, so a refetch with equal data renders nothing. Only plain objects and arrays are compared, to a depth of 500, because deeper recursion can overflow the stack.",
    limits:
      "Values are composed of primitives (including -0 and NaN), Date, dense and sparse arrays, plain and null-prototype objects, and deep arrays up to depth 2000.",
  },
  histories: {
    arbitrary: sharingHistoryArb,
    runs: 120,
    fixedSeeds: [20_261_221],
    states: SHARING_STATES,
    constructed: [
      {
        name: "equal object reused",
        enters: ["equal container reused"],
        build: (): SharingHistory => {
          const box: NonUndefValueSpec = {
            kind: "object",
            nullProto: false,
            entries: [["a", { kind: "num", value: 1 }]],
          };

          return { previous: box, next: box, sameRef: false };
        },
      },
      {
        name: "same object reference short-circuits without walking properties",
        enters: ["same reference short-circuits"],
        build: (): SharingHistory => {
          const box: NonUndefValueSpec = {
            kind: "object",
            nullProto: false,
            entries: [["a", { kind: "num", value: 1 }]],
          };

          return { previous: box, next: box, sameRef: true };
        },
      },
      {
        name: "changed object reuses unchanged child object",
        enters: ["partial reuse in object"],
        build: (): SharingHistory => {
          const child: NonUndefValueSpec = {
            kind: "object",
            nullProto: false,
            entries: [["a", { kind: "num", value: 1 }]],
          };

          return {
            previous: {
              kind: "object",
              nullProto: false,
              entries: [
                ["a", child],
                ["b", { kind: "num", value: 1 }],
              ],
            },
            next: {
              kind: "object",
              nullProto: false,
              entries: [
                ["a", child],
                ["b", { kind: "num", value: 2 }],
              ],
            },
            sameRef: false,
          };
        },
      },
      {
        name: "changed array reuses unchanged prefix and item",
        enters: ["partial reuse in array"],
        build: (): SharingHistory => {
          const child: NonUndefValueSpec = {
            kind: "object",
            nullProto: false,
            entries: [["a", { kind: "num", value: 1 }]],
          };

          return {
            previous: { kind: "array", sparse: false, items: [child, { kind: "num", value: 1 }] },
            next: { kind: "array", sparse: false, items: [child, { kind: "num", value: 2 }] },
            sameRef: false,
          };
        },
      },
      {
        name: "null-prototype and Object.prototype objects do not reuse each other",
        enters: ["prototype mismatch replaced"],
        build: (): SharingHistory => {
          return {
            previous: {
              kind: "object",
              nullProto: false,
              entries: [["a", { kind: "num", value: 1 }]],
            },
            next: { kind: "object", nullProto: true, entries: [["a", { kind: "num", value: 1 }]] },
            sameRef: false,
          };
        },
      },
      {
        name: "changed null-prototype object with own __proto__ keeps null prototype",
        enters: ["null prototype changed preserves null prototype"],
        build: (): SharingHistory => {
          return {
            previous: {
              kind: "object",
              nullProto: true,
              entries: [["a", { kind: "num", value: 1 }]],
            },
            next: {
              kind: "object",
              nullProto: true,
              entries: [
                ["a", { kind: "num", value: 1 }],
                ["__proto__", { kind: "num", value: 2 }],
              ],
            },
            sameRef: false,
          };
        },
      },
      {
        name: "-0 replaces +0 inside an object",
        enters: ["-0 and +0 distinguished"],
        build: (): SharingHistory => {
          return {
            previous: {
              kind: "object",
              nullProto: false,
              entries: [["a", { kind: "num", value: 0 }]],
            },
            next: {
              kind: "object",
              nullProto: false,
              entries: [["a", { kind: "num", value: "neg0" }]],
            },
            sameRef: false,
          };
        },
      },
      {
        name: "object holding NaN is reused",
        enters: ["equal container reused", "NaN container reused"],
        build: (): SharingHistory => {
          const box: NonUndefValueSpec = {
            kind: "object",
            nullProto: false,
            entries: [["a", { kind: "num", value: "nan" }]],
          };

          return { previous: box, next: box, sameRef: false };
        },
      },
      {
        name: "equal Date is not reused",
        enters: ["Date not reused"],
        build: (): SharingHistory => {
          return {
            previous: { kind: "date", time: 1 },
            next: { kind: "date", time: 1 },
            sameRef: false,
          };
        },
      },
      {
        name: "sparse array is not reused",
        enters: ["sparse array not reused"],
        build: (): SharingHistory => {
          return {
            previous: { kind: "array", sparse: true, items: [{ kind: "num", value: 1 }] },
            next: { kind: "array", sparse: true, items: [{ kind: "num", value: 1 }] },
            sameRef: false,
          };
        },
      },
      {
        name: "equal leaf object at depth 500 is reused",
        enters: ["depth 500 reused"],
        build: (): SharingHistory => {
          return {
            previous: { kind: "deep", container: "array", depth: 500, leaf: 1 },
            next: { kind: "deep", container: "array", depth: 500, leaf: 1 },
            sameRef: false,
          };
        },
      },
      {
        name: "equal leaf object at depth 501 is not reused",
        enters: ["depth 501 not reused"],
        build: (): SharingHistory => {
          return {
            previous: { kind: "deep", container: "array", depth: 501, leaf: 1 },
            next: { kind: "deep", container: "array", depth: 501, leaf: 1 },
            sameRef: false,
          };
        },
      },
      {
        name: "equal leaf inside nested objects at depth 500 is reused",
        enters: ["deep object 500 reused"],
        build: (): SharingHistory => {
          return {
            previous: { kind: "deep", container: "object", depth: 500, leaf: 1 },
            next: { kind: "deep", container: "object", depth: 500, leaf: 1 },
            sameRef: false,
          };
        },
      },
      {
        name: "equal leaf inside nested objects at depth 501 is not reused",
        enters: ["deep object 501 not reused"],
        build: (): SharingHistory => {
          return {
            previous: { kind: "deep", container: "object", depth: 501, leaf: 1 },
            next: { kind: "deep", container: "object", depth: 501, leaf: 1 },
            sameRef: false,
          };
        },
      },
      {
        name: "deep nesting beyond 500 finishes without overflow",
        enters: ["very deep value safe"],
        build: (): SharingHistory => {
          return {
            previous: { kind: "deep", container: "array", depth: 2000, leaf: 1 },
            next: { kind: "deep", container: "array", depth: 2000, leaf: 1 },
            sameRef: false,
          };
        },
      },
    ],
  },
  model: (history) => {
    const issues: readonly string[] = [];

    return { issues, idempotent: true, reach: sharingReach(history) };
  },
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: (history, observe) => {
    const client = createTestClient();
    const entry = sharingQueries.item();
    const a = materialize(history.previous);

    if (history.sameRef) {
      let reads = 0;

      const box = {
        get value() {
          reads += 1;

          return a;
        },
      };

      client.set(entry, box);
      const storedA = client.get(entry);
      reads = 0;
      client.set(entry, storedA);
      const storedB = client.get(entry);
      const issues: string[] = [];

      if (!Object.is(storedB, storedA)) {
        issues.push("same reference not preserved");
      }

      if (reads > 0) {
        issues.push(`same reference walked properties (${reads} reads)`);
      }

      observe("result", { issues, idempotent: true });

      return;
    }

    client.set(entry, a);
    const storedA = client.get(entry);
    const b = materialize(history.next);
    client.set(entry, b);
    const storedB = client.get(entry);
    const issues = checkSharingNode(storedA, b, storedB, 0);

    const bCopy = materialize(history.next);
    client.set(entry, bCopy);
    const storedAgain = client.get(entry);

    const idempotent = !isShareableEqual(storedB, bCopy, 0) || Object.is(storedAgain, storedB);

    observe("result", { issues, idempotent });
  },
  check: (_history, trace, expected): Verdict => {
    return (
      differs("result", SHARING_LAW, observed(trace, "result"), {
        issues: expected.issues,
        idempotent: expected.idempotent,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "mismatched prototype is falsely reported as clean",
      law: SHARING_LAW,
      history: {
        constructed: "null-prototype and Object.prototype objects do not reuse each other",
      },
      corrupt: (trace) => {
        return trace.map((entry) => {
          return entry.checkpoint === "result"
            ? {
                ...entry,
                value: { issues: ["depth 0: mismatched prototype reused"], idempotent: true },
              }
            : entry;
        });
      },
    },
  ],
  owns: ["src/core/utils.ts#replaceEqualDeep"],
});

interface FreezeHistory {
  readonly env: "development" | "test" | "production";
  readonly kind:
    | "plain"
    | "null-proto"
    | "array"
    | "date"
    | "sparse-array"
    | "pre-frozen-outer"
    | "depth-500"
    | "depth-501";
}

const FREEZE_STATES = [
  "development freezes plain tree",
  "production freezes nothing",
  "Date stays unfrozen",
  "sparse array stays unfrozen",
  "pre-frozen outer skips unfrozen child",
  "depth 500 frozen",
  "depth 501 unfrozen",
] as const;

type FreezeState = (typeof FREEZE_STATES)[number];

interface FreezeExpected {
  readonly outerFrozen: boolean;
  readonly innerFrozen: boolean;
  readonly reach: FreezeState[];
}

function freezeExpected(history: FreezeHistory): FreezeExpected {
  const dev = history.env !== "production";
  const reach: FreezeState[] = [];

  if (!dev) {
    reach.push("production freezes nothing");

    return { outerFrozen: history.kind === "pre-frozen-outer", innerFrozen: false, reach };
  }

  if (history.kind === "date") {
    reach.push("Date stays unfrozen");

    return { outerFrozen: false, innerFrozen: false, reach };
  }

  if (history.kind === "sparse-array") {
    reach.push("sparse array stays unfrozen");

    return { outerFrozen: false, innerFrozen: false, reach };
  }

  if (history.kind === "pre-frozen-outer") {
    reach.push("pre-frozen outer skips unfrozen child");

    return { outerFrozen: true, innerFrozen: false, reach };
  }

  if (history.kind === "depth-500") {
    reach.push("depth 500 frozen");

    return { outerFrozen: true, innerFrozen: true, reach };
  }

  if (history.kind === "depth-501") {
    reach.push("depth 501 unfrozen");

    return { outerFrozen: true, innerFrozen: false, reach };
  }

  reach.push("development freezes plain tree");

  return { outerFrozen: true, innerFrozen: true, reach };
}

const freezeHistoryArb: fc.Arbitrary<FreezeHistory> = fc.record({
  env: fc.constantFrom("development" as const, "test" as const, "production" as const),
  kind: fc.constantFrom(
    "plain" as const,
    "null-proto" as const,
    "array" as const,
    "date" as const,
    "sparse-array" as const,
    "pre-frozen-outer" as const,
    "depth-500" as const,
    "depth-501" as const
  ),
});

const FREEZE_LAW = "utils/freeze";

const freezeQueries = defineQueries("utils-freeze", {
  item: (): RuntimeValue => {
    return null;
  },
});

interface FreezeTarget {
  readonly root: RuntimeValue;
  readonly inner: RuntimeValue;
}

function buildFreezeTarget(kind: FreezeHistory["kind"]): FreezeTarget {
  if (kind === "date") {
    const date = new Date(1);

    return { root: date, inner: date };
  }

  if (kind === "sparse-array") {
    const sparse: RuntimeValue[] = [];
    sparse.length = 2;
    const inner = { v: 1 };
    sparse[1] = inner;

    return { root: sparse, inner };
  }

  if (kind === "pre-frozen-outer") {
    const inner = { v: 1 };
    const root = Object.freeze({ child: inner });

    return { root, inner };
  }

  if (kind === "depth-500" || kind === "depth-501") {
    const depth = kind === "depth-500" ? 500 : 501;
    const inner = { v: 1 };
    let current: RuntimeValue = inner;

    for (let level = 0; level < depth; level += 1) {
      current = [current];
    }

    return { root: current, inner };
  }

  if (kind === "array") {
    const inner = { v: 1 };

    return { root: [inner], inner };
  }

  const inner = { v: 1 };
  const root = { child: inner };

  if (kind === "null-proto") {
    Object.setPrototypeOf(root, null);
  }

  return { root, inner };
}

oracleProperty({
  id: FREEZE_LAW,
  law: {
    statement:
      "For every cached write, plain objects and dense arrays up to depth 500 are frozen when NODE_ENV !== 'production', already-frozen containers are not walked, non-plain objects and sparse arrays are not frozen, and nothing is frozen when NODE_ENV === 'production'.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-07: in development the cache freezes plain objects and arrays, because structural sharing, notifications, and the comparison with confirmed fail when an app mutates data. Other objects are not frozen, because a class may change its own fields. The depth limit is 500, as in structural sharing.",
    limits: "Freezing is checked via client.set while toggling process.env.NODE_ENV.",
  },
  histories: {
    arbitrary: freezeHistoryArb,
    runs: 60,
    fixedSeeds: [20_261_221],
    states: FREEZE_STATES,
    constructed: [
      {
        name: "development freezes nested plain object",
        enters: ["development freezes plain tree"],
        build: (): FreezeHistory => {
          return { env: "development", kind: "plain" };
        },
      },
      {
        name: "production leaves nested plain object unfrozen",
        enters: ["production freezes nothing"],
        build: (): FreezeHistory => {
          return { env: "production", kind: "plain" };
        },
      },
      {
        name: "Date is not frozen in development",
        enters: ["Date stays unfrozen"],
        build: (): FreezeHistory => {
          return { env: "development", kind: "date" };
        },
      },
      {
        name: "sparse array is not frozen in development",
        enters: ["sparse array stays unfrozen"],
        build: (): FreezeHistory => {
          return { env: "development", kind: "sparse-array" };
        },
      },
      {
        name: "already-frozen outer container stops walking",
        enters: ["pre-frozen outer skips unfrozen child"],
        build: (): FreezeHistory => {
          return { env: "development", kind: "pre-frozen-outer" };
        },
      },
      {
        name: "leaf at depth 500 is frozen",
        enters: ["depth 500 frozen"],
        build: (): FreezeHistory => {
          return { env: "development", kind: "depth-500" };
        },
      },
      {
        name: "leaf at depth 501 is not frozen",
        enters: ["depth 501 unfrozen"],
        build: (): FreezeHistory => {
          return { env: "development", kind: "depth-501" };
        },
      },
    ],
  },
  model: freezeExpected,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: (history, observe) => {
    vi.stubEnv("NODE_ENV", history.env);

    try {
      const client = createTestClient();
      const { root, inner } = buildFreezeTarget(history.kind);
      client.set(freezeQueries.item(), root);
      observe("frozen", {
        outerFrozen: Object.isFrozen(root),
        innerFrozen: Object.isFrozen(inner),
      });
    } finally {
      vi.unstubAllEnvs();
    }
  },
  check: (_history, trace, expected): Verdict => {
    return (
      differs("frozen", FREEZE_LAW, observed(trace, "frozen"), {
        outerFrozen: expected.outerFrozen,
        innerFrozen: expected.innerFrozen,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "production freezes cached object",
      law: FREEZE_LAW,
      history: { constructed: "production leaves nested plain object unfrozen" },
      corrupt: (trace) => {
        return trace.map((entry) => {
          return entry.checkpoint === "frozen"
            ? { ...entry, value: { outerFrozen: true, innerFrozen: true } }
            : entry;
        });
      },
    },
  ],
  owns: ["src/core/utils.ts#freezeInDevelopment"],
});
