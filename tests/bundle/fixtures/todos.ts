import { defineMutation, defineQueries } from "../../../src/index.ts";

export const todoQueries = defineQueries("todos", {
  detail: async (id: number, { signal }) => {
    const response = await fetch(`/api/todos/${id}`, { signal });

    return await response.text();
  },
});

export const addTodo = defineMutation({
  fn: async (title: string) => {
    const response = await fetch("/api/todos", { method: "POST", body: title });

    return await response.text();
  },
  invalidates: [todoQueries.detail],
});
