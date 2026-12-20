import { defineMutation } from "../../../src/index.ts";
import { todoQueries } from "./queries.ts";

export { todoQueries } from "./queries.ts";

export const addTodo = defineMutation({
  fn: async (title: string) => {
    const response = await fetch("/api/todos", { method: "POST", body: title });

    return await response.text();
  },
  invalidates: [todoQueries.detail],
});
