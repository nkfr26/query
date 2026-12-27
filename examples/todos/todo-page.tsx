import { useIsFetching, useQueries, useQuery } from "../../src/index.ts";
import { labelQueries, todoQueries } from "./queries.ts";

// #region todo-page
export function TodoPage({ todoId }: { todoId: number }) {
  const detail = todoQueries.detail(todoId);
  const { data: todo } = useQuery(detail);
  const isFetching = useIsFetching(detail);

  return (
    <article>
      {isFetching && <div>Refreshing...</div>}
      <h1>{todo.title}</h1>
    </article>
  );
}
// #endregion todo-page

// #region edit-todo-page
export function EditTodoPage({ todoId }: { todoId: number }) {
  const { data: todo } = useQuery({ ...todoQueries.detail(todoId), staleTime: Infinity });

  return (
    <form>
      <input name="title" defaultValue={todo.title} />
    </form>
  );
}
// #endregion edit-todo-page

// #region todo-labels-page
export function TodoLabelsPage({ todoId }: { todoId: number }) {
  const [{ data: todo }, { data: labels }] = useQueries([
    todoQueries.detail(todoId),
    labelQueries.list(),
  ]);

  return (
    <article>
      <h1>{todo.title}</h1>
      <ul>
        {labels.map((label) => {
          return <li key={label.id}>{label.name}</li>;
        })}
      </ul>
    </article>
  );
}
// #endregion todo-labels-page
