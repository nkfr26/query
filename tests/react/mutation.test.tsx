import { act, render, renderHook, screen } from "@testing-library/react";
import { startTransition, useActionState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { defineMutation, QueryProvider, useMutation } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

describe(useMutation, () => {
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
                dispatch(undefined);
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

    render(
      <QueryProvider client={createTestClient()}>
        <ClearCompletedButton />
      </QueryProvider>
    );

    act(() => {
      screen.getByRole("button", { name: "Clear completed" }).click();
    });

    await expect(screen.findByText("result: cleared")).resolves.toBeInTheDocument();
    expect(fn).toHaveBeenCalledExactlyOnceWith(undefined);

    act(() => {
      screen.getByRole("button", { name: "Reset" }).click();
    });

    await expect(screen.findByText("result: none")).resolves.toBeInTheDocument();
    expect(fn).toHaveBeenCalledOnce();
  });

  it("returns the same mutate and action when the component renders again", () => {
    const client = createTestClient();

    const saveTodo = defineMutation((title: string) => {
      return title;
    });

    const { result, rerender } = renderHook(
      () => {
        return useMutation(saveTodo);
      },
      {
        wrapper: ({ children }) => {
          return <QueryProvider client={client}>{children}</QueryProvider>;
        },
      }
    );

    const first = result.current;
    rerender();

    expect(result.current.mutate).toBe(first.mutate);
    expect(result.current.action).toBe(first.action);
  });
});
