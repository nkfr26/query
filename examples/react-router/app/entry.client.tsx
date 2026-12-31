import { startTransition } from "react";
import { hydrateRoot } from "react-dom/client";
import { HydratedRouter } from "react-router/dom";

import { QueryProvider, receiveQueryData } from "../../../src/index.ts";
import { makeQueryClient } from "../../todos/api.ts";

const client = makeQueryClient();

receiveQueryData(client);

startTransition(() => {
  hydrateRoot(
    document,
    <QueryProvider client={client}>
      <HydratedRouter />
    </QueryProvider>
  );
});
