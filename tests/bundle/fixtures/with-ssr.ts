import { dehydrate, hydrate } from "../../../src/core/hydration.ts";
import { defineQueries } from "../../../src/index.ts";
import { createTestClient } from "../../support/client.ts";

const todoQueries = defineQueries("todos", {
  detail: async (id: number, { signal }) => {
    const response = await fetch(`/api/todos/${id}`, { signal });

    return await response.text();
  },
});

const server = createTestClient();

await server.query(todoQueries.detail(1));

const browser = createTestClient();

hydrate(browser, dehydrate(server));

await browser.query(todoQueries.detail(1));
