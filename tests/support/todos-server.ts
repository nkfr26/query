import { delay, http, HttpResponse } from "msw";
import * as v from "valibot";

import type { Todo } from "../../examples/todos/types.ts";

export function afterPending(log: readonly string[]): string | undefined {
  const start = log.findIndex((line) => {
    return line.startsWith("Adding todo...");
  });

  return log.slice(start).find((line) => {
    return line.startsWith("Create Todo");
  });
}

export function todosHandlers(todos: Todo[]) {
  return [
    http.get("*/api/todos", async () => {
      await delay(30);

      return HttpResponse.json(todos);
    }),
    http.post("*/api/todos", async ({ request }) => {
      const { title } = v.parse(v.object({ title: v.string() }), await request.json());
      await delay(30);
      const todo = { id: todos.length + 1, title, done: false };
      todos.push(todo);

      return HttpResponse.json(todo, { status: 201 });
    }),
  ];
}
