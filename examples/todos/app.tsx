import { TodoListPage } from "./todo-list-page.tsx";

export function App() {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <title>Todos</title>
      </head>
      <body>
        <TodoListPage filters="all" />
      </body>
    </html>
  );
}
