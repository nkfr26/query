import { Suspense } from "react";
import { ErrorBoundary } from "react-error-boundary";
import type { FallbackProps } from "react-error-boundary";

import { useQuery, useQueryClient } from "../../src/index.ts";
import { AddTodoForm } from "./add-todo-form.tsx";
import { todoQueries } from "./queries.ts";
import { ToggleTodoButton } from "./toggle-todo-button.tsx";

function TodoListSkeleton() {
  return <p>Loading...</p>;
}

function TodoList({ filters }: { filters: string }) {
  const { data: todos, confirmed } = useQuery(todoQueries.list(filters));
  const confirmedTodos = new Set(confirmed);

  return (
    <ul>
      {todos.map((todo) => {
        return (
          <li key={todo.id} style={{ opacity: confirmedTodos.has(todo) ? 1 : 0.5 }}>
            {todo.title}
            <ToggleTodoButton todo={todo} />
          </li>
        );
      })}
    </ul>
  );
}

function TodoListError({ resetErrorBoundary }: FallbackProps) {
  return (
    <div>
      There was an error!
      <button type="button" onClick={resetErrorBoundary}>
        Try again
      </button>
    </div>
  );
}

export function TodoListPage({ filters }: { filters: string }) {
  const client = useQueryClient();

  return (
    <>
      <AddTodoForm />
      <ErrorBoundary
        onReset={() => {
          void client.invalidate();
        }}
        FallbackComponent={TodoListError}
      >
        <Suspense fallback={<TodoListSkeleton />}>
          <TodoList filters={filters} />
        </Suspense>
      </ErrorBoundary>
    </>
  );
}
