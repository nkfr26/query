import { Field, Form, setErrors, useForm } from "@formisch/react";
import * as v from "valibot";

import { useMutation } from "../../src/index.ts";
import { addTodo } from "./mutations.ts";
import { useNavigate } from "./router.ts";

const newTodoSchema = v.object({ title: v.pipe(v.string(), v.nonEmpty()) });

export function CreateTodoPage() {
  const form = useForm({ schema: newTodoSchema });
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
          const titleErrors = result.error.fields["title"];

          if (titleErrors) {
            setErrors(form, { path: ["title"], errors: titleErrors });
          }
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
      <button type="submit">Create Todo</button>
    </Form>
  );
}
