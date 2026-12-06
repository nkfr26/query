import { setTimeout as sleep } from "node:timers/promises";

import { fireEvent, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { clearCompletedTodos } from "../../examples/todos/mutations.ts";
import { todoQueries } from "../../examples/todos/queries.ts";
import { toasts } from "../../examples/todos/toast.ts";
import { TodoListPage } from "../../examples/todos/todo-list-page.tsx";
import { QueryProvider, useMutation } from "../../src/index.ts";
import { changes, CommitLog, mount } from "../support/mount.tsx";
import { describeTodo, todosHandlers } from "../support/todos-server.ts";
import { server } from "./vitest.setup.ts";

function ClearCompletedButton() {
  const { mutate: clearCompleted } = useMutation(clearCompletedTodos);

  return (
    <button
      type="button"
      onClick={() => {
        void clearCompleted({
          optimistic: ({ set }) => {
            set(todoQueries.list, (old) => {
              return old.filter((todo) => {
                return !todo.done;
              });
            });
          },
        });
      }}
    >
      Clear completed
    </button>
  );
}

function rows(log: readonly string[]): string[] {
  return changes(
    log.filter((line) => {
      return line !== "";
    })
  );
}

async function renderList(withClearButton = false) {
  const log: string[] = [];

  mount(
    <QueryProvider client={makeQueryClient()}>
      <CommitLog log={log} selector="li" describe={describeTodo}>
        <TodoListPage filters="all" />
      </CommitLog>
      {withClearButton && <ClearCompletedButton />}
    </QueryProvider>
  );
  await expect(screen.findByText("Do Laundry")).resolves.toBeInTheDocument();

  return log;
}

describe("ToggleTodoButton", () => {
  afterEach(() => {
    toasts.length = 0;
  });

  it("toggles at once as unconfirmed, then shows the server's todo without going back", async () => {
    server.use(...todosHandlers([{ id: 1, title: "Do Laundry", done: false }]));
    const log = await renderList();

    fireEvent.click(screen.getByRole("button", { name: "Mark as done" }));

    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("Do Laundry (Mark as open)");
    });
    expect(rows(log)).toStrictEqual([
      "Do Laundry (Mark as done)",
      "Do Laundry (Mark as open, unconfirmed)",
      "Do Laundry (Mark as open)",
    ]);
  });

  it("goes back and shows a toast when the update fails", async () => {
    server.use(
      http.put("*/api/todos/:id", () => {
        return HttpResponse.json(
          { title: "Conflict", detail: "Do Laundry was changed elsewhere" },
          { status: 409, headers: { "Content-Type": "application/problem+json" } }
        );
      }),
      ...todosHandlers([{ id: 1, title: "Do Laundry", done: false }])
    );
    const log = await renderList();

    fireEvent.click(screen.getByRole("button", { name: "Mark as done" }));

    await vi.waitFor(() => {
      expect(toasts).toStrictEqual(["Do Laundry was changed elsewhere"]);
    });
    await vi.waitFor(() => {
      expect(rows(log)).toStrictEqual([
        "Do Laundry (Mark as done)",
        "Do Laundry (Mark as open, unconfirmed)",
        "Do Laundry (Mark as done)",
      ]);
    });
  });
});

describe("AddTodoForm with optimistic", () => {
  it("shows the new todo at once, unconfirmed and not toggleable, until the server's todo arrives", async () => {
    server.use(...todosHandlers([{ id: 1, title: "Do Laundry", done: false }]));
    const log = await renderList();
    const input = screen.getByRole("textbox");
    fireEvent.input(input, { target: { value: "Buy Milk" } });
    fireEvent.change(input, { target: { value: "Buy Milk" } });

    fireEvent.click(screen.getByRole("button", { name: "Add Todo" }));

    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("Do Laundry (Mark as done) | Buy Milk (Mark as done, unconfirmed)");
    });
    expect(
      screen.getAllByRole<HTMLButtonElement>("button", { name: "Mark as done" })[1]?.disabled
    ).toBeTruthy();

    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("Do Laundry (Mark as done) | Buy Milk (Mark as done)");
    });
    expect(
      screen.getAllByRole<HTMLButtonElement>("button", { name: "Mark as done" })[1]?.disabled
    ).toBeFalsy();
  });
});

describe("clearCompleted with optimistic", () => {
  it("takes the done todos out at once and keeps them out", async () => {
    server.use(
      ...todosHandlers([
        { id: 1, title: "Do Laundry", done: false },
        { id: 2, title: "Buy Milk", done: true },
      ])
    );
    const log = await renderList(true);

    fireEvent.click(screen.getByRole("button", { name: "Clear completed" }));

    await vi.waitFor(() => {
      expect(rows(log)).toStrictEqual([
        "Do Laundry (Mark as done) | Buy Milk (Mark as open)",
        "Do Laundry (Mark as done)",
      ]);
    });
    await sleep(150);

    expect(rows(log)).toStrictEqual([
      "Do Laundry (Mark as done) | Buy Milk (Mark as open)",
      "Do Laundry (Mark as done)",
    ]);
  });
});
