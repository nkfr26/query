import { Suspense } from "react";
import { createRoot } from "react-dom/client";

import { QueryProvider, useQuery } from "../../../src/index.ts";
import { createTestClient } from "../../support/client.ts";
import { todoQueries } from "./queries.ts";

function Todo() {
  const { data } = useQuery(todoQueries.detail(1));

  return <p>{data}</p>;
}

createRoot(document.body).render(
  <QueryProvider client={createTestClient}>
    <Suspense>
      <Todo />
    </Suspense>
  </QueryProvider>
);
