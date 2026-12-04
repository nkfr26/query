import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { todoQueries } from "../../examples/todos/queries.ts";
import { TodoPage } from "../../examples/todos/todo-page.tsx";
import { dehydrate, hydrate } from "../../src/core/hydration.ts";
import { QueryProvider } from "../../src/index.ts";

describe("data that arrives after the page is shown", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("replaces older data on screen", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    const client = makeQueryClient();
    client.set(todoQueries.detail(1), { id: 1, title: "Do Laundry", done: false });

    await act(() => {
      return render(
        <QueryProvider client={client}>
          <TodoPage todoId={1} />
        </QueryProvider>
      );
    });

    vi.setSystemTime(1000);
    const server = makeQueryClient();
    server.set(todoQueries.detail(1), { id: 1, title: "Walk the Dog", done: false });

    hydrate(client, dehydrate(server));

    await expect(
      screen.findByRole("heading", { name: "Walk the Dog" })
    ).resolves.toBeInTheDocument();
  });
});
