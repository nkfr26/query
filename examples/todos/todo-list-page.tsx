/* oxlint-disable anti-slop/require-readable-spacing, react/no-unstable-nested-components, react/button-has-type, typescript/no-floating-promises -- kept as written in SPEC.md */
import { Suspense } from "react";
import { ErrorBoundary } from "react-error-boundary";

import { useQuery, useQueryClient } from "../../src/index.ts";
import { AddTodoForm } from "./add-todo-form.tsx";
import { todoQueries } from "./queries.ts";

function TodoListSkeleton() {
  return <p>Loading...</p>;
}

function TodoList({ filters }: { filters: string }) {
  const { data: todos, confirmed } = useQuery(todoQueries.list(filters));
  return (
    <ul>
      {todos.map((todo) => {
        return (
          <li key={todo.id} style={{ opacity: confirmed.includes(todo) ? 1 : 0.5 }}>
            {todo.title}
          </li>
        );
      })}
    </ul>
  );
}

export function TodoListPage({ filters }: { filters: string }) {
  const client = useQueryClient();
  return (
    <>
      <AddTodoForm />
      <ErrorBoundary
        onReset={() => {
          client.invalidate();
        }}
        fallbackRender={({ resetErrorBoundary }) => {
          return (
            <div>
              There was an error!
              <button onClick={resetErrorBoundary}>Try again</button>
            </div>
          );
        }}
      >
        <Suspense fallback={<TodoListSkeleton />}>
          <TodoList filters={filters} />
        </Suspense>
      </ErrorBoundary>
    </>
  );
}
