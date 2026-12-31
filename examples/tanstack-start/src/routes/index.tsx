import { createFileRoute } from "@tanstack/react-router";
import { Suspense } from "react";

import { TodoPage } from "../../../todos/todo-page.tsx";

function Index() {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <TodoPage todoId={1} />
    </Suspense>
  );
}

export const Route = createFileRoute("/")({ component: Index });
