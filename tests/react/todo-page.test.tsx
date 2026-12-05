import { act, render, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { Suspense } from "react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { EditTodoPage, TodoPage, TodoTitle } from "../../examples/todos/todo-page.tsx";
import { QueryProvider } from "../../src/index.ts";
import type { QueryClient } from "../../src/index.ts";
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

  it("shows the todo in TodoPage, TodoTitle, and EditTodoPage", async () => {
    await renderWith(
      makeQueryClient(),
      <Suspense fallback={<p>loading</p>}>
        <TodoPage todoId={2} />
        <TodoTitle todoId={2} />
        <EditTodoPage todoId={2} />
      </Suspense>
    );

    await expect(screen.findAllByRole("heading", { name: "Buy Milk" })).resolves.toHaveLength(2);
    expect(screen.getByRole("textbox")).toHaveProperty("value", "Buy Milk");
  });
});
