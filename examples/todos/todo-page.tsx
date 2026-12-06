import { useQuery } from "../../src/index.ts";
import { todoQueries } from "./queries.ts";

export function TodoPage({ todoId }: { todoId: number }) {
  const { data: todo, isFetching } = useQuery(todoQueries.detail(todoId));

  return (
    <article>
      {isFetching && <div>Refreshing...</div>}
      <h1>{todo.title}</h1>
    </article>
  );
}

export function TodoTitle({ todoId }: { todoId: number }) {
  const { data: title } = useQuery({
    ...todoQueries.detail(todoId),
    select: (todo) => {
      return todo.title;
    },
  });

  return <h1>{title}</h1>;
}

export function EditTodoPage({ todoId }: { todoId: number }) {
  const { data: todo } = useQuery({ ...todoQueries.detail(todoId), staleTime: Infinity });

  return (
    <form>
      <input name="title" defaultValue={todo.title} />
    </form>
  );
}
