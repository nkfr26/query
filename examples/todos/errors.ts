/* oxlint-disable anti-slop/no-unknown-parameters -- these functions receive thrown values, and they are where those values get parsed */
import { isHTTPError } from "ky";
import * as v from "valibot";

export type AppError =
  | { kind: "conflict"; message: string }
  | { kind: "validation"; message: string; fields: Partial<Record<string, [string, ...string[]]>> }
  | { kind: "unexpected"; message: string; cause: unknown };

type FieldErrors = Extract<AppError, { kind: "validation" }>["fields"];

const ProblemSchema = v.object({
  title: v.optional(v.string()),
  detail: v.optional(v.string()),
  errors: v.optional(v.array(v.object({ pointer: v.string(), detail: v.string() }))),
});

function toFieldErrorsFromProblem(
  errors: v.InferOutput<typeof ProblemSchema>["errors"] = []
): FieldErrors {
  const fields: FieldErrors = {};

  for (const { pointer, detail } of errors) {
    const field = pointer.replace(/^#\//u, "");
    const messages = fields[field];

    if (messages === undefined) {
      fields[field] = [detail];
    } else {
      messages.push(detail);
    }
  }

  return fields;
}

function getProblem(error: unknown) {
  const parsed = isHTTPError(error) ? v.safeParse(ProblemSchema, error.data) : undefined;

  return parsed?.success === true ? parsed.output : undefined;
}

export function getErrorMessage(error: unknown, fallback: string): string {
  const problem = getProblem(error);

  return problem?.detail ?? problem?.title ?? fallback;
}

export function toAppError(error: unknown): AppError {
  if (isHTTPError(error)) {
    switch (error.response.status) {
      case 401: {
        throw error;
      }

      case 409: {
        return { kind: "conflict", message: getErrorMessage(error, "already in use") };
      }

      case 422: {
        return {
          kind: "validation",
          message: getErrorMessage(error, "invalid input"),
          fields: toFieldErrorsFromProblem(getProblem(error)?.errors),
        };
      }

      default: {
        break;
      }
    }
  }

  return {
    kind: "unexpected",
    message: getErrorMessage(error, "an unknown error occurred"),
    cause: error,
  };
}
