import { describe, expect, it } from "vite-plus/test";

import { todoQueries } from "../../examples/todos/queries.ts";
import { defineQueries, describeScope } from "../../src/index.ts";

describe(describeScope, () => {
  it("names each level of a scope", () => {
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

  it("names a definition called name", () => {
    const projectQueries = defineQueries("projects", {
      name: () => {
        return "Alpha";
      },
    });

    expect(describeScope(projectQueries.name)).toStrictEqual({
      namespace: "projects",
      definition: "name",
    });
  });

  it("describes a spread entry like the entry", () => {
    expect(describeScope({ ...todoQueries.detail(1), staleTime: Infinity })).toStrictEqual(
      describeScope(todoQueries.detail(1))
    );
  });
});
