import { Suspense } from "react";
import { createRoot } from "react-dom/client";

import { defineQueries, QueryProvider, useQuery } from "../../../src/index.ts";
import { createTestClient } from "../../support/client.ts";

const todoQueries = defineQueries("todos", {
  detail: async (id: number, { signal }) => {
    const response = await fetch(`/api/todos/${id}`, { signal });

    return await response.text();
  },
});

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
