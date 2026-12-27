import { isHTTPError } from "ky";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { api } from "../../examples/todos/api.ts";
import { getErrorMessage, toAppError } from "../../examples/todos/errors.ts";
import { projectQueries, todoQueries } from "../../examples/todos/queries.ts";
import type { Todo } from "../../examples/todos/types.ts";
import { defineMutation, noop } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

vi.mock(import("../../examples/todos/api.ts"), async (importOriginal) => {
  const mod = await importOriginal();

  return { ...mod, api: mod.api.extend({ baseUrl: "http://localhost", retry: 0 }) };
});

const server = setupServer(
  http.get("*/todos/:id", ({ params }) => {
    return HttpResponse.json({ id: Number(params["id"]), title: "Do Laundry", done: false });
  }),
  http.put("*/todos/:id", async ({ request }) => {
    return HttpResponse.json(await request.json());
  }),
  http.post("*/todos", () => {
    return HttpResponse.json({ id: 3, title: "Buy Milk", done: false }, { status: 201 });
  }),
  http.delete("*/todos/:id", ({ params }) => {
    return HttpResponse.json(null, { status: params["id"] === "1" ? 404 : 500 });
  })
);

describe("the options of defineMutation", () => {
  beforeAll(() => {
    server.listen();
  });

  afterEach(() => {
    server.resetHandlers();
  });

  afterAll(() => {
    server.close();
  });

  it("invalidates only the scopes that a function picks from the input", async () => {
    // #region invalidates
    const updateTodo = defineMutation({
      fn: async (newTodo: Todo) => {
        return await api.put(`todos/${newTodo.id}`, { json: newTodo }).json<Todo>();
      },
      invalidates: ({ input }) => {
        return [todoQueries.detail(input.id), todoQueries.list];
      },
    });
    // #endregion invalidates

    const client = createTestClient();
    await client.query(todoQueries.detail(1));
    await client.query(todoQueries.detail(2));

    const requested: string[] = [];

    server.events.on("request:start", ({ request }) => {
      requested.push(new URL(request.url).pathname);
    });

    await client.mutate(updateTodo, { input: { id: 1, title: "Do Laundry", done: true } });
    await client.query(todoQueries.detail(1));
    await client.query(todoQueries.detail(2));

    expect(requested).toStrictEqual(["/api/todos/1", "/api/todos/1"]);
  });

  it("ends without the refetches outside awaits", async () => {
    // #region awaits
    const addTodo = defineMutation({
      fn: async (newTodo: { title: string }) => {
        return await api.post("todos", { json: newTodo }).json<Todo>();
      },
      awaits: [todoQueries],
    });
    // #endregion awaits

    const { promise: projects, resolve: respond } = Promise.withResolvers<Response>();

    server.use(
      http.get("*/projects", async () => {
        return await projects;
      })
    );

    const client = createTestClient();
    const loading = client.query(projectQueries.list());

    const result = await client.mutate(addTodo, { input: { title: "Buy Milk" } });

    expect(result.success).toBeTruthy();
    expect(client.get(projectQueries.list())).toBeUndefined();

    respond(HttpResponse.json({ data: [] }));
    await loading.catch(noop);
  });

  it("returns the errors of the definition's own toError", async () => {
    // #region to-error
    const removeTodo = defineMutation({
      fn: async (id: number) => {
        await api.delete(`todos/${id}`);
      },
      toError: (error) => {
        if (isHTTPError(error) && error.response.status === 404) {
          return {
            kind: "deleted" as const,
            message: getErrorMessage(error, "this todo was deleted"),
          };
        }

        return toAppError(error);
      },
    });
    // #endregion to-error

    const client = createTestClient();

    await expect(client.mutate(removeTodo, { input: 1 })).resolves.toStrictEqual({
      success: false,
      error: { kind: "deleted", message: "this todo was deleted" },
    });
    await expect(client.mutate(removeTodo, { input: 2 })).resolves.toMatchObject({
      error: { kind: "unexpected" },
    });
  });
});
