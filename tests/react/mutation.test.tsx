import { act, render, screen } from "@testing-library/react";
import { startTransition, useActionState } from "react";
import type { ReactNode } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

import { defineMutation, QueryProvider, useMutation } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

const failure = new Error("401 Unauthorized");

const signIn = defineMutation({
  fn: (_password: string) => {
    throw failure;
  },
  toError: (error) => {
    throw error;
  },
});

function renderWithBoundary(ui: ReactNode) {
  const client = createTestClient({
    mutations: {
      toError: (error) => {
        return { kind: "unexpected", message: "unexpected", cause: error };
      },
    },
  });

  return render(
    <QueryProvider client={client}>
      <ErrorBoundary
        fallbackRender={({ error }) => {
          return <p>{`boundary: ${error === failure ? "the error of fn" : String(error)}`}</p>;
        }}
      >
        {ui}
      </ErrorBoundary>
    </QueryProvider>
  );
}

function SignInForm() {
  const { action } = useMutation(signIn);
  const [, dispatch] = useActionState(action, null);

  return (
    <button
      type="button"
      onClick={() => {
        startTransition(() => {
          dispatch({ input: "hunter2" });
        });
      }}
    >
      Sign in
    </button>
  );
}

function click(name: string) {
  act(() => {
    screen.getByRole("button", { name }).click();
  });
}

describe(useMutation, () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("throws to the Error Boundary and rejects when toError throws, outside any transition", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    const rejected = Promise.withResolvers<unknown>();

    function SignInButton() {
      const { mutate } = useMutation(signIn);

      return (
        <button
          type="button"
          onClick={() => {
            mutate({ input: "hunter2" }).catch(rejected.resolve);
          }}
        >
          Sign in
        </button>
      );
    }

    renderWithBoundary(<SignInButton />);
    click("Sign in");

    await expect(screen.findByText("boundary: the error of fn")).resolves.toBeInTheDocument();
    await expect(rejected.promise).resolves.toBe(failure);
  });

  it("throws to the Error Boundary when toError throws in a useActionState action", async () => {
    vi.spyOn(console, "error").mockReturnValue();

    renderWithBoundary(<SignInForm />);
    click("Sign in");

    await expect(screen.findByText("boundary: the error of fn")).resolves.toBeInTheDocument();
  });

  it("sends with no options when dispatched with no argument, and resets to null on reset", async () => {
    const fn = vi.fn<() => string>(() => {
      return "cleared";
    });

    const clearCompletedTodos = defineMutation(fn);

    function ClearCompletedButton() {
      const { action } = useMutation(clearCompletedTodos);
      const [result, dispatch, isPending] = useActionState(action, null);

      return (
        <>
          <p>{isPending ? "pending" : `result: ${result?.data ?? "none"}`}</p>
          <button
            type="button"
            onClick={() => {
              startTransition(() => {
                // @ts-expect-error React's types for useActionState make a payload that dispatch() may leave out drop "reset"; at runtime the action receives undefined
                dispatch();
              });
            }}
          >
            Clear completed
          </button>
          <button
            type="button"
            onClick={() => {
              startTransition(() => {
                dispatch("reset");
              });
            }}
          >
            Reset
          </button>
        </>
      );
    }

    renderWithBoundary(<ClearCompletedButton />);
    click("Clear completed");

    await expect(screen.findByText("result: cleared")).resolves.toBeInTheDocument();
    expect(fn).toHaveBeenCalledExactlyOnceWith(undefined);

    click("Reset");

    await expect(screen.findByText("result: none")).resolves.toBeInTheDocument();
    expect(fn).toHaveBeenCalledOnce();
  });

  it("requires the call object when fn takes an input", () => {
    const addTodo = defineMutation((newTodo: { title: string }) => {
      return { id: 1, ...newTodo, done: false };
    });

    function AddTodoButtons() {
      const { mutate, action } = useMutation(addTodo);
      const [, add] = useActionState(action, null);

      return (
        <button
          type="button"
          onClick={() => {
            // @ts-expect-error addTodo needs its input
            void mutate();
            startTransition(() => {
              // @ts-expect-error addTodo needs its input
              add();
              add({ input: { title: "Do Laundry" } });
              add("reset");
            });
          }}
        >
          Add
        </button>
      );
    }

    expectTypeOf(AddTodoButtons).toBeFunction();
  });
});
