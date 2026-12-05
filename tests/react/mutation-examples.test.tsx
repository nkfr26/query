import { act, fireEvent, render, screen } from "@testing-library/react";
import { delay, http, HttpResponse } from "msw";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { CreateTodoPage } from "../../examples/todos/create-todo-page.tsx";
import { navigations } from "../../examples/todos/router.ts";
import { TodoListPage } from "../../examples/todos/todo-list-page.tsx";
import { QueryProvider } from "../../src/index.ts";
import { CommitLog, mount } from "../support/mount.tsx";
import { afterPending, describeTodo, todosHandlers } from "../support/todos-server.ts";
import { server } from "./vitest.setup.ts";

async function renderWithClient(ui: ReactElement) {
  const client = makeQueryClient();

  return await act(() => {
    return render(<QueryProvider client={client}>{ui}</QueryProvider>);
  });
}

function typeTitle(title: string) {
  const input = screen.getByRole("textbox");
  fireEvent.input(input, { target: { value: title } });
  fireEvent.change(input, { target: { value: title } });
}

describe("AddTodoForm", () => {
  it("enables the button in the same commit that shows the new todo", async () => {
    server.use(...todosHandlers([{ id: 1, title: "Do Laundry", done: false }]));
    const log: string[] = [];
    mount(
      <QueryProvider client={makeQueryClient()}>
        <CommitLog log={log} selector="form button, li" describe={describeTodo}>
          <TodoListPage filters="all" />
        </CommitLog>
      </QueryProvider>
    );
    await expect(screen.findByText("Do Laundry")).resolves.toBeInTheDocument();

    typeTitle("Buy Milk");
    fireEvent.click(screen.getByRole("button", { name: "Create Todo" }));

    await vi.waitFor(() => {
      expect(afterPending(log)).toBe(
        "Create Todo | Do Laundry (Mark as done) | Buy Milk (Mark as done)"
      );
    });
    expect(log).toContain(
      "Adding todo... | Do Laundry (Mark as done) | Buy Milk (Mark as done, unconfirmed)"
    );
  });

  it("shows the error that toError returns", async () => {
    server.use(
      http.post("*/api/todos", () => {
        return HttpResponse.json(
          { title: "Conflict", detail: "Buy Milk is already on the list" },
          { status: 409, headers: { "Content-Type": "application/problem+json" } }
        );
      })
    );
    await renderWithClient(<TodoListPage filters="all" />);
    await expect(screen.findByText("Do Laundry")).resolves.toBeInTheDocument();

    typeTitle("Buy Milk");
    fireEvent.click(screen.getByRole("button", { name: "Create Todo" }));

    await expect(screen.findByText("Buy Milk is already on the list")).resolves.toBeInTheDocument();
  });
});

describe("the Formisch example", () => {
  afterEach(() => {
    navigations.length = 0;
  });

  it("awaits mutate in the submit handler and navigates to the new todo", async () => {
    server.use(...todosHandlers([{ id: 1, title: "Do Laundry", done: false }]));
    await renderWithClient(<CreateTodoPage />);

    typeTitle("Buy Milk");
    fireEvent.click(screen.getByRole("button", { name: "Create Todo" }));

    await expect
      .poll(() => {
        return navigations;
      })
      .toStrictEqual([{ to: "/todos/$todoId", params: { todoId: "2" } }]);
  });

  it("sets the field errors of a validation error on the form", async () => {
    server.use(
      http.post("*/api/todos", async () => {
        await delay(10);

        return HttpResponse.json(
          { title: "Unprocessable", errors: [{ pointer: "#/title", detail: "title is taken" }] },
          { status: 422, headers: { "Content-Type": "application/problem+json" } }
        );
      })
    );
    await renderWithClient(<CreateTodoPage />);

    typeTitle("Buy Milk");
    fireEvent.click(screen.getByRole("button", { name: "Create Todo" }));

    await expect(screen.findByText("title is taken")).resolves.toBeInTheDocument();
    expect(navigations).toStrictEqual([]);
  });
});
