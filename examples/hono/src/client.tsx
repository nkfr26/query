import { hydrateRoot } from "react-dom/client";

import { QueryProvider, receiveQueryData } from "../../../src/index.ts";
import { makeQueryClient } from "../../todos/api.ts";
import { App } from "./app.tsx";

const client = makeQueryClient();

receiveQueryData(client);

hydrateRoot(
  document,
  <QueryProvider client={client}>
    <App />
  </QueryProvider>
);
