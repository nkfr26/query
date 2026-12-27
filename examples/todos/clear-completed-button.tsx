import { useTransition } from "react";

import { useMutation } from "../../src/index.ts";
import { clearCompletedTodos } from "./mutations.ts";
import { todoQueries } from "./queries.ts";

export function ClearCompletedButton() {
  const { mutate: clearCompleted } = useMutation(clearCompletedTodos);
  const [isPending, startTransition] = useTransition();

  return (
    <button
      type="button"
      onClick={() => {
        startTransition(async () => {
          await clearCompleted({
            optimistic: ({ set }) => {
              set(todoQueries.list, (old) => {
                return old.filter((todo) => {
                  return !todo.done;
                });
              });
            },
          });
        });
      }}
      disabled={isPending}
    >
      Clear completed
    </button>
  );
}
