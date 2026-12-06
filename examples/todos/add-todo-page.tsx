import { Field, Form, setErrors, useForm } from "@formisch/react";
import * as v from "valibot";

import { useMutation } from "../../src/index.ts";
import { addTodo } from "./mutations.ts";
import { useNavigate } from "./router.ts";

const NewTodoSchema = v.object({ title: v.pipe(v.string(), v.nonEmpty()) });

export function AddTodoPage() {
  const form = useForm({ schema: NewTodoSchema });
  const { mutate: add } = useMutation(addTodo);
  const navigate = useNavigate();

  return (
    <Form
      of={form}
      onSubmit={async (values) => {
        const result = await add({ input: values });

        if (result.success) {
          navigate({ to: "/todos/$todoId", params: { todoId: String(result.data.id) } });
        } else if (result.error.kind === "validation") {
          setErrors(form, { path: ["title"], errors: result.error.fields["title"] ?? null });
        }
      }}
    >
      <Field of={form} path={["title"]}>
        {(field) => {
          return (
            <div>
              <input {...field.props} value={field.input} />
              {field.errors && <p role="alert">{field.errors[0]}</p>}
            </div>
          );
        }}
      </Field>
      <button type="submit">Add Todo</button>
    </Form>
  );
}
