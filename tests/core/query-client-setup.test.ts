import { describe, expect, it } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { toasts } from "../../examples/todos/toast.ts";
import { defineQueries } from "../../src/index.ts";

describe("the client setup example in SPEC.md", () => {
  it("shows a toast only when a refetch of cached data fails", async () => {
    const todoQueries = defineQueries("toast-todos", {
      list: (filters: string) => {
        throw new Error(`${filters} offline`);
      },
    });

    const client = makeQueryClient();

    await expect(client.query(todoQueries.list("all"))).rejects.toStrictEqual(
      new Error("all offline")
    );
    expect(toasts).toStrictEqual([]);

    client.set(todoQueries.list("done"), []);
    await client.invalidate(todoQueries.list("done"));

    await expect(client.query(todoQueries.list("done"))).rejects.toStrictEqual(
      new Error("done offline")
    );
    expect(toasts).toStrictEqual(["Something went wrong"]);
  });
});
