import { act, render, screen } from "@testing-library/react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { todoQueries } from "../../examples/todos/queries.ts";
import { TodoPage } from "../../examples/todos/todo-page.tsx";
import { dehydrate, hydrate } from "../../src/core/hydration.ts";
import { defineQueries, QueryProvider, useQuery } from "../../src/index.ts";
import type { QueryClient } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { sleep } from "../support/sleep.ts";

const titleQueries = defineQueries("ssr-titles", {
  detail: async (id: number) => {
    await sleep(10);

    return `Todo ${id}`;
  },
});

function Title() {
  const { data } = useQuery(titleQueries.detail(1));

  return <h1>{data}</h1>;
}

describe("a server render", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the client it made when the shell suspends", async () => {
    vi.stubGlobal("window", undefined);
    const makeClient = vi.fn<() => QueryClient>(createTestClient);

    const stream = await renderToReadableStream(
      <QueryProvider client={makeClient}>
        <Title />
      </QueryProvider>
    );

    await stream.allReady;

    await expect(new Response(stream).text()).resolves.toBe("<h1>Todo 1</h1>");
    expect(makeClient).toHaveBeenCalledOnce();
  });
});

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
