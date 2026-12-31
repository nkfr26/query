import { defineMutation } from "../../../src/index.ts";
import { createTestClient } from "../../support/client.ts";
import { todoQueries } from "./queries.ts";

defineMutation({
  fn: async (title: string) => {
    const response = await fetch("/api/todos", { method: "POST", body: title });

    return await response.text();
  },
  invalidates: [todoQueries.detail],
});

await createTestClient().query(todoQueries.detail(1));
