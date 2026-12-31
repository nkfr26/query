import { Suspense } from "react";

import { TodoPage } from "../../todos/todo-page.tsx";

export function App() {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <title>Todo</title>
      </head>
      <body>
        <Suspense fallback={<p>Loading...</p>}>
          <TodoPage todoId={1} />
        </Suspense>
      </body>
    </html>
  );
}
