import { describe, expect, it } from "vite-plus/test";

import { labelQueries, todoQueries } from "../../examples/todos/queries.ts";
import { describeScope } from "../../src/index.ts";

describe(describeScope, () => {
  it("describes each level as in the SPEC table", () => {
    expect(describeScope(todoQueries)).toStrictEqual({ namespace: "todos" });
    expect(describeScope(todoQueries.detail)).toStrictEqual({
      namespace: "todos",
      definition: "detail",
    });
    expect(describeScope(todoQueries.detail(1))).toStrictEqual({
      namespace: "todos",
      definition: "detail",
      input: 1,
    });
  });

  it("describes a spread entry like the entry", () => {
    expect(describeScope({ ...todoQueries.detail(1), staleTime: Infinity })).toStrictEqual(
      describeScope(todoQueries.detail(1))
    );
  });

  it("describes list() and list(undefined) the same way", () => {
    expect(describeScope(labelQueries.list())).toStrictEqual(
      describeScope(labelQueries.list(undefined))
    );
  });
});
