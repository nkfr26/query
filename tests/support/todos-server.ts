import { delay, http, HttpResponse } from "msw";
import * as v from "valibot";

import type { Todo } from "../../examples/todos/types.ts";

export function describeTodo(element: HTMLElement): string {
  if (element.tagName !== "LI") {
    return element.textContent;
  }

  const title = element.firstChild?.textContent ?? "";
  const toggle = element.querySelector("button")?.textContent ?? "";

  return `${title} (${toggle}${element.style.opacity === "0.5" ? ", unconfirmed" : ""})`;
}

export function afterPending(log: readonly string[]): string | undefined {
  const start = log.findIndex((line) => {
    return line.startsWith("Adding todo...");
  });

  return log.slice(start).find((line) => {
    return line.startsWith("Add Todo");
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
    http.put("*/api/todos/:id", async ({ request }) => {
      const todo = v.parse(
        v.object({ id: v.number(), title: v.string(), done: v.boolean() }),
        await request.json()
      );

      await delay(30);
      todos.splice(
        todos.findIndex(({ id }) => {
          return id === todo.id;
        }),
        1,
        todo
      );

      return HttpResponse.json(todo);
    }),
    http.delete("*/api/todos/:id", async ({ params }) => {
      await delay(30);
      todos.splice(
        0,
        todos.length,
        ...todos.filter(({ id }) => {
          return id !== Number(params["id"]);
        })
      );

      return new HttpResponse(null, { status: 204 });
    }),
    http.delete("*/api/todos", async () => {
      await delay(30);
      todos.splice(
        0,
        todos.length,
        ...todos.filter(({ done }) => {
          return !done;
        })
      );

      return new HttpResponse(null, { status: 204 });
    }),
  ];
}
