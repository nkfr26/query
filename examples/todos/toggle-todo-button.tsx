import { useTransition } from "react";

import { useMutation } from "../../src/index.ts";
import { updateTodo } from "./mutations.ts";
import { todoQueries } from "./queries.ts";
import { toast } from "./toast.ts";
import type { Todo } from "./types.ts";

export function ToggleTodoButton({ todo }: { todo: Todo }) {
  const { mutate: update } = useMutation(updateTodo);
  const [, startTransition] = useTransition();

  return (
    <button
      type="button"
      onClick={() => {
        startTransition(async () => {
          const newTodo = { ...todo, done: !todo.done };

          const result = await update({
            input: newTodo,
            optimistic: ({ set }) => {
              set(todoQueries.list, (old, { input: filters }) => {
                return old.flatMap((item) => {
                  const next = item.id === newTodo.id ? newTodo : item;

                  return filters !== "done" || next.done ? [next] : [];
                });
              });
            },
          });

          if (!result.success) {
            toast.error(result.error.message);
          }
        });
      }}
      disabled={todo.id === -1}
    >
      {todo.done ? "Mark as open" : "Mark as done"}
    </button>
  );
}
