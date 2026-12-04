import { describe, expect, it } from "vite-plus/test";

import { share } from "../../src/core/share.ts";

describe(share, () => {
  it("takes a Date from the new value even when the old value holds an equal-looking one", () => {
    const next = { at: new Date(2) };
    const replacing = { when: new Date(0) };

    expect(share({ at: new Date(1) }, next).at).toBe(next.at);
    expect(share<{ when: object }>({ when: {} }, replacing).when).toBe(replacing.when);
  });

  it("reuses an equal object without a prototype", () => {
    const previous = { owner: { __proto__: null, id: 1 } };

    expect(share(previous, { owner: { __proto__: null, id: 1 } }).owner).toBe(previous.owner);
  });

  it("replaces null with the new object", () => {
    expect(share({ owner: null }, { owner: { id: 1 } })).toStrictEqual({ owner: { id: 1 } });
  });

  it("replaces an object with an array of the same keys", () => {
    expect(share({ tags: {} }, { tags: [] })).toStrictEqual({ tags: [] });
  });

  it("keeps the holes of a sparse array", () => {
    const next = ["a"];
    next[2] = "c";

    expect(share(["a", "b", "c"], next)).toStrictEqual(next);
  });
});
