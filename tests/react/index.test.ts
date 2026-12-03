import { describe, expect, it } from "vite-plus/test";

import { react } from "../../src/react/index.ts";

describe("react module", () => {
  it("exports a placeholder", () => {
    expect(react).toBe("react");
  });
});
