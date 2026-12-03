/* oxlint-disable anti-slop/require-readable-spacing, typescript/promise-function-async -- kept as written in SPEC.md */
import { defineQueries } from "../../src/index.ts";
import { api } from "./api.ts";
import type { Label, Todo } from "./types.ts";

export const todoQueries = defineQueries("todos", {
  list: async (filters: string, { signal, client }) => {
    const todos = await api.get("todos", { searchParams: { filters }, signal }).json<Todo[]>();
    for (const todo of todos) {
      client.set(todoQueries.detail(todo.id), todo);
    }
    return todos;
  },
  detail: {
    fn: (id: number, { signal }) => {
      return api.get(`todos/${id}`, { signal }).json<Todo>();
    },
    staleTime: 5000,
  },
});

export const labelQueries = defineQueries("labels", {
  list: {
    fn: (_, { signal }) => {
      return api.get("labels", { signal }).json<Label[]>();
    },
    // rarely changes, so the automatic invalidation after mutations skips it
    staleTime: Infinity,
  },
});
