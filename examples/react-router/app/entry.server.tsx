import { AsyncLocalStorage } from "node:async_hooks";

import { renderToReadableStream } from "react-dom/server";
import { ServerRouter } from "react-router";
import type { EntryContext } from "react-router";

import { injectQueryData, QueryProvider } from "../../../src/index.ts";
import { makeQueryClient, readRequestWith } from "../../todos/api.ts";

const asyncLocalStorage = new AsyncLocalStorage<Request>();

readRequestWith(() => asyncLocalStorage.getStore());

export default async function handleRequest(
  request: Request,
  status: number,
  headers: Headers,
  routerContext: EntryContext
) {
  return await asyncLocalStorage.run(request, async () => {
    const client = makeQueryClient();

    const stream = await renderToReadableStream(
      <QueryProvider client={client}>
        <ServerRouter context={routerContext} url={request.url} />
      </QueryProvider>
    );

    headers.set("content-type", "text/html");

    return new Response(stream.pipeThrough(injectQueryData(client)), { status, headers });
  });
}
