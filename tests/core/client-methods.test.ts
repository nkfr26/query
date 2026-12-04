import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import * as v from "valibot";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vite-plus/test";

import { addTodo, clearCompletedTodos, updateTodo } from "../../examples/todos/mutations.ts";
import { todoQueries } from "../../examples/todos/queries.ts";
import type { Todo } from "../../examples/todos/types.ts";
import type { QueryEntry } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

vi.mock(import("../../examples/todos/api.ts"), async (importOriginal) => {
  const mod = await importOriginal();

  return { ...mod, api: mod.api.extend({ baseUrl: "http://localhost", retry: 0 }) };
});

const serverTodos: Todo[] = [
  { id: 1, title: "Do Laundry", done: false },
  { id: 2, title: "Buy Milk", done: true },
];

const server = setupServer();

function serve(requests: string[]) {
  server.use(
    http.get("*/todos", ({ request }) => {
      const { pathname, search, searchParams } = new URL(request.url);
      requests.push(`${pathname}${search}`);
      const filters = searchParams.get("filters");

      return HttpResponse.json(
        serverTodos.filter((item) => {
          return filters !== "done" || item.done;
        })
      );
    }),
    http.get("*/todos/:id", ({ request, params }) => {
      const { pathname } = new URL(request.url);
      requests.push(pathname);

      return HttpResponse.json(
        serverTodos.find((item) => {
          return item.id === Number(params["id"]);
        })
      );
    }),
    http.post("*/todos", async ({ request }) => {
      const { pathname } = new URL(request.url);
      requests.push(`POST ${pathname}`);
      const { title } = v.parse(v.object({ title: v.string() }), await request.json());

      return HttpResponse.json({ id: 3, title, done: false }, { status: 201 });
    }),
    http.put("*/todos/:id", async ({ request }) => {
      const { pathname } = new URL(request.url);
      requests.push(`PUT ${pathname}`);

      return HttpResponse.json(await request.json());
    }),
    http.delete("*/todos", ({ request }) => {
      const { pathname, search } = new URL(request.url);
      requests.push(`DELETE ${pathname}${search}`);

      return new HttpResponse(null, { status: 204 });
    })
  );
}

describe("the client and mutation examples in SPEC.md", () => {
  beforeAll(() => {
    server.listen();
  });

  afterEach(() => {
    server.resetHandlers();
  });

  afterAll(() => {
    server.close();
  });

  it("runs as written without React", async () => {
    const requests: string[] = [];
    serve(requests);

    const client = createTestClient();
    const todo: Todo = { id: 1, title: "Do Laundry", done: true };
    const deletedId = 2;
    const filters = "all";
    await client.query(todoQueries.list(filters));

    // returns cached data if fresh, otherwise fetches
    await client.query(todoQueries.detail(1));

    // prefetch
    client.query(todoQueries.detail(1)).catch(() => {
      // swallow errors here, because usually they will fetch again in `useQuery`
    });

    // uses cached data even if it is old
    await client.query({ ...todoQueries.detail(1), staleTime: Infinity });

    // one method covers `getQueryData` and `getQueriesData` in TanStack Query
    // an entry gives `Todo | undefined`, and a definition gives `[entry, Todo][]`
    client.get(todoQueries.detail(1));

    client.get(todoQueries.detail);

    expectTypeOf(client.get(todoQueries.detail(1))).toEqualTypeOf<Todo | undefined>();
    expectTypeOf(client.get(todoQueries.detail)).toEqualTypeOf<
      [QueryEntry<Todo, number>, Todo][]
    >();

    // one method covers `setQueryData` and `setQueriesData` in TanStack Query
    client.set(todoQueries.detail(1), todo);

    client.set(todoQueries.list, (old) => {
      return old.filter((item) => {
        return item.id !== deletedId;
      });
    });

    // invalidate every query in the cache
    // the promise resolves once the refetch settles, and never rejects
    await client.invalidate();

    await client.invalidate(todoQueries);

    await client.invalidate(todoQueries.list);

    await client.invalidate(todoQueries.detail(1));

    await client.invalidate(todoQueries.list, {
      predicate: ({ input }) => {
        return input !== filters;
      },
    });

    const result = await client.mutate(addTodo, { input: { title: "Do Laundry" } });

    await client.mutate(clearCompletedTodos);

    expect({ result, requests }).toStrictEqual({
      result: { success: true, data: { id: 3, title: "Do Laundry", done: false } },
      requests: ["/api/todos?filters=all", "POST /api/todos", "DELETE /api/todos?done=true"],
    });
    expect(client.get(todoQueries.detail)).toStrictEqual([
      [todoQueries.detail(1), todo],
      [todoQueries.detail(2), serverTodos[1]],
    ]);
    expect(client.get(todoQueries.list(filters))).toStrictEqual([serverTodos[0]]);

    client.clear();

    expect(client.get(todoQueries.detail)).toStrictEqual([]);
    await expect(client.query(todoQueries.detail(1))).resolves.toStrictEqual(serverTodos[0]);
  });

  it("writes the response of updateTodo and refetches only the lists", async () => {
    const requests: string[] = [];
    serve(requests);

    const client = createTestClient();
    await client.query(todoQueries.list("all"));
    const updated = { id: 1, title: "Do Laundry", done: true };

    await expect(client.mutate(updateTodo, { input: updated })).resolves.toStrictEqual({
      success: true,
      data: updated,
    });
    await expect(client.query(todoQueries.detail(1))).resolves.toStrictEqual(updated);
    await client.query(todoQueries.list("all"));

    expect(requests).toStrictEqual([
      "/api/todos?filters=all",
      "PUT /api/todos/1",
      "/api/todos?filters=all",
    ]);
  });
});
