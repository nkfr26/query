import { AsyncLocalStorage } from "node:async_hooks";

import { renderToReadableStream } from "react-dom/server";

import { QueryProvider, injectQueryData } from "../../src/index.ts";
import { makeQueryClient, readRequestWith } from "./api.ts";
import { App } from "./app.tsx";

const requestStorage = new AsyncLocalStorage<Request>();

readRequestWith(() => {
  return requestStorage.getStore();
});

export async function handler(request: Request) {
  return await requestStorage.run(request, async () => {
    const client = makeQueryClient();

    const stream = await renderToReadableStream(
      <QueryProvider client={client}>
        <App />
      </QueryProvider>,
      { bootstrapScripts: ["/main.js"] }
    );

    return new Response(stream.pipeThrough(injectQueryData(client)), {
      headers: { "content-type": "text/html" },
    });
  });
}
