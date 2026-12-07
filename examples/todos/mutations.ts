import { defineMutation } from "../../src/index.ts";
import { api } from "./api.ts";
import { todoQueries } from "./queries.ts";
import type { Todo } from "./types.ts";

export const addTodo = defineMutation(async (newTodo: { title: string }) => {
  return await api.post("todos", { json: newTodo }).json<Todo>();
});

export const updateTodo = defineMutation({
  fn: async (newTodo: Todo) => {
    return await api.put(`todos/${newTodo.id}`, { json: newTodo }).json<Todo>();
  },
  updates: ({ data, set }) => {
    set(todoQueries.detail(data.id), data);
  },
  invalidates: [todoQueries.list],
});

export const removeTodo = defineMutation({
  fn: async (id: number) => {
    await api.delete(`todos/${id}`);
  },
  updates: ({ input, remove }) => {
    remove(todoQueries.detail(input));
  },
});

export const clearCompletedTodos = defineMutation(async () => {
  await api.delete("todos", { searchParams: { done: true } });
});
