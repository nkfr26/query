/* oxlint-disable anti-slop/require-readable-spacing -- kept as written in SPEC.md */
import { useQuery } from "../../src/index.ts";
import { todoQueries } from "./queries.ts";
import type { Todo } from "./types.ts";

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

function EditTodoForm({ defaultValues }: { defaultValues: Todo }) {
  return (
    <form>
      <input name="title" defaultValue={defaultValues.title} />
    </form>
  );
}

export function EditTodoPage({ todoId }: { todoId: number }) {
  const { data: todo } = useQuery({ ...todoQueries.detail(todoId), staleTime: Infinity });
  return <EditTodoForm defaultValues={todo} />;
}
