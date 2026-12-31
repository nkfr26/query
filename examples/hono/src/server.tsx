import { Hono } from "hono";
import { contextStorage, getContext } from "hono/context-storage";
import { renderToReadableStream } from "react-dom/server";

import { injectQueryData, QueryProvider } from "../../../src/index.ts";
import { makeQueryClient, readRequestWith } from "../../todos/api.ts";
import { App } from "./app.tsx";

readRequestWith(() => getContext().req.raw);

const app = new Hono();

app.use(contextStorage());

app.get("/api/todos/:id", (c) =>
  c.json({ id: Number(c.req.param("id")), title: "Do Laundry", done: false })
);

app.get("/", async (c) => {
  const client = makeQueryClient();

  const stream = await renderToReadableStream(
    <QueryProvider client={client}>
      <App />
    </QueryProvider>,
    { bootstrapModules: ["/src/client.tsx"] }
  );

  return c.body(stream.pipeThrough(injectQueryData(client)), 200, { "content-type": "text/html" });
});

export default app;
