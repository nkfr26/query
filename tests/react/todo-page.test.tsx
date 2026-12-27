import { setTimeout as sleep } from "node:timers/promises";

import { act, render, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { Suspense } from "react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { toAppError } from "../../examples/todos/errors.ts";
import { removeTodo } from "../../examples/todos/mutations.ts";
import { EditTodoPage, TodoLabelsPage, TodoPage } from "../../examples/todos/todo-page.tsx";
import type { Todo } from "../../examples/todos/types.ts";
import { createQueryClient, QueryProvider } from "../../src/index.ts";
import type { QueryClient } from "../../src/index.ts";
import { todosHandlers } from "../support/todos-server.ts";
import { server } from "./vitest.setup.ts";

async function renderWith(client: QueryClient, ui: ReactNode) {
  return await act(() => {
    return render(<QueryProvider client={client}>{ui}</QueryProvider>);
  });
}

describe("the detail screens", () => {
  beforeEach(() => {
    server.use(
      http.get("*/todos/:id", ({ params }) => {
        return HttpResponse.json({ id: Number(params["id"]), title: "Buy Milk", done: false });
      })
    );
  });

  it("shows the todo in TodoPage and EditTodoPage", async () => {
    await renderWith(
      makeQueryClient(),
      <Suspense fallback={<p>loading</p>}>
        <TodoPage todoId={2} />
        <EditTodoPage todoId={2} />
      </Suspense>
    );

    await expect(screen.findByRole("heading", { name: "Buy Milk" })).resolves.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveProperty("value", "Buy Milk");
  });

  it("shows the todo and the labels together in TodoLabelsPage", async () => {
    server.use(
      http.get("*/labels", () => {
        return HttpResponse.json([{ id: 1, name: "Home" }]);
      })
    );

    await renderWith(
      makeQueryClient(),
      <Suspense fallback={<p>loading</p>}>
        <TodoLabelsPage todoId={2} />
      </Suspense>
    );

    await expect(screen.findByRole("heading", { name: "Buy Milk" })).resolves.toBeInTheDocument();
    expect(screen.getByRole("listitem").textContent).toBe("Home");
  });

  it("keeps showing the todo that removeTodo deletes, without refetching it into a 404", async () => {
    const todos: Todo[] = [{ id: 2, title: "Buy Milk", done: false }];
    const requested = vi.fn<() => void>();

    server.use(
      ...todosHandlers(todos),
      http.get("*/todos/:id", ({ params }) => {
        requested();

        const todo = todos.find(({ id }) => {
          return id === Number(params["id"]);
        });

        return todo === undefined
          ? HttpResponse.json({ title: "Not Found" }, { status: 404 })
          : HttpResponse.json(todo);
      })
    );

    const onError = vi.fn<() => void>();
    const client = createQueryClient({ queries: { onError }, mutations: { toError: toAppError } });

    await renderWith(
      client,
      <Suspense fallback={<p>loading</p>}>
        <TodoPage todoId={2} />
      </Suspense>
    );
    await expect(screen.findByRole("heading", { name: "Buy Milk" })).resolves.toBeInTheDocument();
    await sleep(20);

    await expect(client.mutate(removeTodo, { input: 2 })).resolves.toStrictEqual({
      success: true,
      data: undefined,
    });

    expect(screen.getByRole("heading", { name: "Buy Milk" })).toBeInTheDocument();
    expect(requested).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });
});
