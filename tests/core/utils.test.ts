import { describe, expect, it } from "vite-plus/test";

import { freezeInDevelopment, replaceEqualDeep } from "../../src/core/utils.ts";

interface Nested {
  readonly child?: Nested;
}

function nested(depth: number): Nested {
  let value: Nested = {};

  for (let level = 0; level < depth; level += 1) {
    value = { child: value };
  }

  return value;
}

function innermost(value: Nested): Nested {
  let current = value;

  while (current.child !== undefined) {
    current = current.child;
  }

  return current;
}

type NestedList = readonly NestedList[];

function nestedList(depth: number): NestedList {
  let value: NestedList = [];

  for (let level = 0; level < depth; level += 1) {
    value = [value];
  }

  return value;
}

function innermostList(value: NestedList): NestedList {
  let current = value;
  let [child] = current;

  while (child !== undefined) {
    current = child;
    [child] = current;
  }

  return current;
}

describe(replaceEqualDeep, () => {
  it("takes a Date from the new value even when the old value holds an equal-looking one", () => {
    const next = { at: new Date(2) };
    const replacing = { when: new Date(0) };

    expect(replaceEqualDeep({ at: new Date(1) }, next).at).toBe(next.at);
    expect(replaceEqualDeep<{ when: object }>({ when: {} }, replacing).when).toBe(replacing.when);
  });

  it("reuses an equal object without a prototype", () => {
    const previous = { owner: { __proto__: null, id: 1 } };

    expect(replaceEqualDeep(previous, { owner: { __proto__: null, id: 1 } }).owner).toBe(
      previous.owner
    );
  });

  it("replaces null with the new object", () => {
    expect(replaceEqualDeep({ owner: null }, { owner: { id: 1 } })).toStrictEqual({
      owner: { id: 1 },
    });
  });

  it("replaces an object with an array of the same keys", () => {
    expect(replaceEqualDeep({ tags: {} }, { tags: [] })).toStrictEqual({ tags: [] });
  });

  it("keeps the holes of a sparse array", () => {
    const next = ["a"];
    next[2] = "c";

    expect(replaceEqualDeep(["a", "b", "c"], next)).toStrictEqual(next);
  });

  it("reuses equal parts 500 levels deep, and takes the new parts below that", () => {
    const previous = nested(500);
    const next = nested(501);

    expect(replaceEqualDeep(previous, nested(500))).toBe(previous);
    expect(innermost(replaceEqualDeep(nested(501), next))).toBe(innermost(next));
  });

  it("does not overflow the stack on deeply nested data", () => {
    const next = nested(100_000);
    const nextList = nestedList(100_000);

    expect(innermost(replaceEqualDeep(nested(100_000), next))).toBe(innermost(next));
    expect(innermostList(replaceEqualDeep(nestedList(100_000), nextList))).toBe(
      innermostList(nextList)
    );
  });
});

describe(freezeInDevelopment, () => {
  it("freezes plain objects 500 levels deep, and leaves the ones below that", () => {
    expect(Object.isFrozen(innermost(freezeInDevelopment(nested(500))))).toBeTruthy();
    expect(Object.isFrozen(innermost(freezeInDevelopment(nested(501))))).toBeFalsy();
  });

  it("does not overflow the stack on deeply nested data", () => {
    expect(Object.isFrozen(freezeInDevelopment(nested(100_000)))).toBeTruthy();
  });
});
