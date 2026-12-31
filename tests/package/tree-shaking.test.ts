import { describe, expect, it } from "vite-plus/test";

import { aliasSrcToDist } from "../support/alias-src-to-dist.ts";
import { bundle } from "../support/bundle.ts";

describe("tree shaking of dist", () => {
  it.each([
    { fixture: "unused-definition.ts", used: "used-marker", unused: ["unused-marker"] },
    { fixture: "unused-mutation.ts", used: "/api/todos/", unused: ["POST", "invalidates"] },
    {
      fixture: "unused-infinite.ts",
      used: "/api/todos/",
      unused: ["projects", "getNextPageParam"],
    },
  ])("drops the unused definition in $fixture", async ({ fixture, used, unused }) => {
    const code = await bundle(fixture, { plugins: [aliasSrcToDist()] });

    expect(code).toContain(used);

    for (const marker of unused) {
      expect(code).not.toContain(marker);
    }
  });
});
