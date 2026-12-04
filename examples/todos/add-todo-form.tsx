import { useActionState } from "react";
import * as v from "valibot";

import { useMutation } from "../../src/index.ts";
import type { AppError } from "./errors.ts";
import { addTodo } from "./mutations.ts";
import { todoQueries } from "./queries.ts";

const newTodoSchema = v.object({ title: v.string() });

function ErrorMessage({ error }: { error: AppError }) {
  return <p role="alert">{error.message}</p>;
}

export function AddTodoForm() {
  const { action } = useMutation(addTodo);
  const [result, add, isPending] = useActionState(action, null);

  return (
    <form
      action={(formData) => {
        const { title } = v.parse(newTodoSchema, Object.fromEntries(formData));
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
        {isPending ? "Adding todo..." : "Create Todo"}
      </button>
      {result?.error && <ErrorMessage error={result.error} />}
    </form>
  );
}
