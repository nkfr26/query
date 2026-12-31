import { Suspense } from "react";

import { TodoPage } from "../../../todos/todo-page.tsx";

export default function Index() {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <TodoPage todoId={1} />
    </Suspense>
  );
}
