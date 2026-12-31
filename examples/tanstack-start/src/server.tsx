import { createSsrStreamResponse, renderRouterToStream } from "@tanstack/react-router/ssr/server";
import {
  createStartHandler,
  defineHandlerCallback,
  getRequest,
  StartServer,
} from "@tanstack/react-start/server";
import { createServerEntry } from "@tanstack/react-start/server-entry";

import { injectQueryData, QueryProvider } from "../../../src/index.ts";
import { makeQueryClient, readRequestWith } from "../../todos/api.ts";

readRequestWith(getRequest);

const handler = defineHandlerCallback(async ({ request, router, responseHeaders }) => {
  const client = makeQueryClient();

  const { response } = await renderRouterToStream({
    request,
    router,
    responseHeaders,
    children: (
      <QueryProvider client={client}>
        <StartServer router={router} />
      </QueryProvider>
    ),
  });

  return createSsrStreamResponse(
    router,
    new Response(response.body?.pipeThrough(injectQueryData(client)), response)
  );
});

export default createServerEntry({ fetch: createStartHandler(handler) });
