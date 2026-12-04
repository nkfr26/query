import { defineQueries, injectQueryData, receiveQueryData } from "../../../src/index.ts";
import { createTestClient } from "../../support/client.ts";

const todoQueries = defineQueries("todos", {
  detail: async (id: number, { signal }) => {
    const response = await fetch(`/api/todos/${id}`, { signal });

    return await response.text();
  },
});

const server = createTestClient();

await server.query(todoQueries.detail(1));

const html = new Response("<p>todo</p>").body?.pipeThrough(injectQueryData(server));

await html?.pipeTo(new WritableStream());

const browser = createTestClient();

receiveQueryData(browser);

await browser.query(todoQueries.detail(1));
