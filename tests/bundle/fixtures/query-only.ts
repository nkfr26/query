import { createQueryClient, defineQueries } from "../../../src/index.ts";

const todoQueries = defineQueries("todos", {
  detail: async (id: number, { signal }) => {
    const response = await fetch(`/api/todos/${id}`, { signal });

    return await response.text();
  },
});

const client = createQueryClient();

await client.query(todoQueries.detail(1));
