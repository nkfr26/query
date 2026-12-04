import { defineQueries, infinite } from "../../src/index.ts";
import { api } from "./api.ts";
import type { Label, ProjectPage, Todo } from "./types.ts";

export const todoQueries = defineQueries("todos", {
  list: async (filters: string, { signal, client }) => {
    const todos = await api.get("todos", { searchParams: { filters }, signal }).json<Todo[]>();

    for (const todo of todos) {
      client.set(todoQueries.detail(todo.id), todo);
    }

    return todos;
  },
  detail: {
    fn: async (id: number, { signal }) => {
      return await api.get(`todos/${id}`, { signal }).json<Todo>();
    },
    staleTime: 5000,
  },
});

export const labelQueries = defineQueries("labels", {
  list: {
    fn: async (_, { signal }) => {
      return await api.get("labels", { signal }).json<Label[]>();
    },
    // rarely changes, so the automatic invalidation after mutations skips it
    staleTime: Infinity,
  },
});

export const projectQueries = defineQueries("projects", {
  // an infinite query is one entry that is fetched page by page
  list: infinite({
    fn: async (_, { signal, pageParam }) => {
      return await api
        .get("projects", { searchParams: { cursor: pageParam }, signal })
        .json<ProjectPage>();
    },
    initialPageParam: 0,
    getNextPageParam: ({ lastPage }) => {
      return lastPage.nextCursor;
    },
  }),
});
