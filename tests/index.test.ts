import { describe, expect, it } from "vite-plus/test";

import { fn } from "../src/index.ts";

describe(fn, () => {
  it("return a greeting", () => {
    expect(fn()).toBe("Hello, Vite+!");
  });
});
