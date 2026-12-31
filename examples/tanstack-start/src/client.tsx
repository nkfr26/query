import { StartClient } from "@tanstack/react-start/client";
import { startTransition } from "react";
import { hydrateRoot } from "react-dom/client";

import { QueryProvider, receiveQueryData } from "../../../src/index.ts";
import { makeQueryClient } from "../../todos/api.ts";

const client = makeQueryClient();

receiveQueryData(client);

startTransition(() => {
  hydrateRoot(
    document,
    <QueryProvider client={client}>
      <StartClient />
    </QueryProvider>
  );
});
