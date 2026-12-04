import { defineQueries } from "../../../src/index.ts";
import { createTestClient } from "../../support/client.ts";

const todoQueries = defineQueries("todos", {
  detail: async (id: number, { signal }) => {
    const response = await fetch(`/api/todos/${id}`, { signal });

    return await response.text();
  },
});

const client = createTestClient();

await client.query(todoQueries.detail(1));
