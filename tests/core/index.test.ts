import { describe, expect, it } from "vite-plus/test";

import { core } from "../../src/core/index.ts";

describe("core module", () => {
  it("exports a placeholder", () => {
    expect(core).toBe("core");
  });
});
