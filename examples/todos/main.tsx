// The page loads this browser entry point with a script tag (`bootstrapScripts` in server.tsx),
// so no module imports it.
// fallow-ignore-file unused-file
import { hydrateRoot } from "react-dom/client";

import { QueryProvider, receiveQueryData } from "../../src/index.ts";
import { makeQueryClient } from "./api.ts";
import { App } from "./app.tsx";

const client = makeQueryClient();

receiveQueryData(client);

hydrateRoot(
  document,
  <QueryProvider client={client}>
    <App />
  </QueryProvider>
);
