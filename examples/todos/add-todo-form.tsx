import { useActionState } from "react";
import * as v from "valibot";

import { useMutation } from "../../src/index.ts";
import { addTodo } from "./mutations.ts";
import { todoQueries } from "./queries.ts";

const NewTodoSchema = v.object({ title: v.string() });

export function AddTodoForm() {
  const { action } = useMutation(addTodo);
  const [result, add, isPending] = useActionState(action, null);

  return (
    <form
      action={(formData) => {
        const { title } = v.parse(NewTodoSchema, Object.fromEntries(formData));
        add({
          input: { title },
          optimistic: ({ set }) => {
            set(todoQueries.list("all"), (old) => {
              return [...old, { id: -1, title, done: false }];
            });
          },
        });
      }}
    >
      <input name="title" />
      <button type="submit" disabled={isPending}>
        {isPending ? "Adding todo..." : "Add Todo"}
      </button>
      {result?.error && <p role="alert">{result.error.message}</p>}
    </form>
  );
}
