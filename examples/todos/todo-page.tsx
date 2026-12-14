import { useIsFetching, useQuery } from "../../src/index.ts";
import { todoQueries } from "./queries.ts";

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

export function EditTodoPage({ todoId }: { todoId: number }) {
  const { data: todo } = useQuery({ ...todoQueries.detail(todoId), staleTime: Infinity });

  return (
    <form>
      <input name="title" defaultValue={todo.title} />
    </form>
  );
}
