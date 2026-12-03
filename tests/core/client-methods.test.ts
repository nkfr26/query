/* oxlint-disable no-shadow, no-inline-comments, no-warning-comments -- the example is kept as written in SPEC.md */
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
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

import { todoQueries } from "../../examples/todos/queries.ts";
import type { Todo } from "../../examples/todos/types.ts";
import { createQueryClient } from "../../src/index.ts";
import type { QueryEntry } from "../../src/index.ts";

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
    })
  );
}

describe("the client methods example in SPEC.md", () => {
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

    const client = createQueryClient();
    const todo: Todo = { id: 1, title: "Do Laundry", done: true };
    const deletedId = 2;
    const filters = "all";
    await client.query(todoQueries.list(filters));

    // returns cached data if fresh, otherwise fetches
    await client.query(todoQueries.detail(1));
    // prefetch. swallow errors here, because usually they will fetch again in `useQuery`
    client.query(todoQueries.detail(1)).catch(() => {});
    // uses cached data even if it is old
    await client.query({ ...todoQueries.detail(1), staleTime: Infinity });

    // one method covers `getQueryData` and `getQueriesData` in TanStack Query
    client.get(todoQueries.detail(1)); // Todo | undefined
    client.get(todoQueries.detail); // [entry, Todo][]

    expectTypeOf(client.get(todoQueries.detail(1))).toEqualTypeOf<Todo | undefined>();
    expectTypeOf(client.get(todoQueries.detail)).toEqualTypeOf<
      [QueryEntry<Todo, number>, Todo][]
    >();

    // one method covers `setQueryData` and `setQueriesData` in TanStack Query
    client.set(todoQueries.detail(1), todo);
    client.set(todoQueries.list, (old) => {
      return old.filter((todo) => {
        return todo.id !== deletedId;
      });
    });

    // resolves once the refetch settles, and never rejects
    await client.invalidate(); // invalidate every query in the cache
    await client.invalidate(todoQueries);
    await client.invalidate(todoQueries.list);
    await client.invalidate(todoQueries.detail(1));
    await client.invalidate(todoQueries.list, {
      predicate: ({ input }) => {
        return input !== filters;
      },
    });

    expect(requests).toStrictEqual(["/api/todos?filters=all"]);
    expect(client.get(todoQueries.detail)).toStrictEqual([
      [todoQueries.detail(1), todo],
      [todoQueries.detail(2), serverTodos[1]],
    ]);
    expect(client.get(todoQueries.list(filters))).toStrictEqual([serverTodos[0]]);

    client.clear();

    expect(client.get(todoQueries.detail)).toStrictEqual([]);
    await expect(client.query(todoQueries.detail(1))).resolves.toStrictEqual(serverTodos[0]);
  });
});
