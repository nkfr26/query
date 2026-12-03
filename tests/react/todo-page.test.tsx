import { act, render, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { Profiler, Suspense } from "react";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { todoQueries } from "../../examples/todos/queries.ts";
import { EditTodoPage, TodoPage, TodoTitle } from "../../examples/todos/todo-page.tsx";
import { QueryProvider } from "../../src/index.ts";
import type { QueryClient } from "../../src/index.ts";
import { mount } from "../support/mount.tsx";
import "../support/setup.ts";
import { sleep } from "../support/sleep.ts";

vi.mock(import("../../examples/todos/api.ts"), async (importOriginal) => {
  const mod = await importOriginal();

  return { ...mod, api: mod.api.extend({ retry: 0 }) };
});

const server = setupServer(
  http.get("*/todos/:id", ({ params }) => {
    return HttpResponse.json({ id: Number(params["id"]), title: "Buy Milk", done: false });
  })
);

async function renderWith(client: QueryClient, ui: ReactNode) {
  return await act(() => {
    return render(<QueryProvider client={client}>{ui}</QueryProvider>);
  });
}

describe("the detail screens", () => {
  beforeAll(() => {
    server.listen();
  });

  afterEach(() => {
    server.resetHandlers();
  });

  afterAll(() => {
    server.close();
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

  it("commits TodoTitle only when the title changes", async () => {
    const client = makeQueryClient();
    client.set(todoQueries.detail(1), { id: 1, title: "Do Laundry", done: false });
    let commits = 0;

    const container = mount(
      <QueryProvider client={client}>
        <Profiler
          id="title"
          onRender={() => {
            commits += 1;
          }}
        >
          <TodoTitle todoId={1} />
        </Profiler>
      </QueryProvider>
    );

    await sleep(20);
    client.set(todoQueries.detail(1), { id: 1, title: "Do Laundry", done: true });
    await sleep(20);

    expect(commits).toBe(1);

    client.set(todoQueries.detail(1), { id: 1, title: "Buy Milk", done: true });
    await sleep(20);

    expect(commits).toBe(2);
    expect(container.textContent).toBe("Buy Milk");
  });
});
