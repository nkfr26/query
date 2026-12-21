import { describe, expect, it } from "vite-plus/test";

import { noop } from "../../src/index.ts";

describe(noop, () => {
  it("swallows a rejected promise with catch", async () => {
    await expect(Promise.reject(new Error("failed")).catch(noop)).resolves.toBeUndefined();
  });
});
