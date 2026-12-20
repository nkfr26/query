import { describe, expect, it } from "vite-plus/test";

import { labelQueries, todoQueries } from "../../examples/todos/queries.ts";
import { defineQueries } from "../../src/index.ts";

describe(defineQueries, () => {
  it("puts the definition's staleTime on its entries", () => {
    expect(todoQueries.detail(1).staleTime).toBe(5000);
    expect(labelQueries.list().staleTime).toBe(Infinity);
    expect(todoQueries.list("all")).not.toHaveProperty("staleTime");
  });
});
