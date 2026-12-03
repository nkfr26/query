/* oxlint-disable vitest/consistent-test-it, vitest/require-top-level-describe, vitest/prefer-expect-resolves, require-unicode-regexp, anti-slop/require-readable-spacing -- kept as written in SPEC.md */
import { act, render, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import type { ReactElement } from "react";
import { describe, expect, test } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { TodoListPage } from "../../examples/todos/todo-list-page.tsx";
import { QueryProvider } from "../../src/index.ts";
import { server } from "./vitest.setup.ts";

async function renderWithClient(ui: ReactElement) {
  const client = makeQueryClient();
  return await act(() => {
    return render(<QueryProvider client={client}>{ui}</QueryProvider>);
  });
}

describe("query component", () => {
  test("successful query component", async () => {
    await renderWithClient(<TodoListPage filters="all" />);
    expect(await screen.findByText(/do laundry/i)).toBeInTheDocument();
  });

  test("failure query component", async () => {
    server.use(
      http.get("*", () => {
        return HttpResponse.error();
      })
    );
    await renderWithClient(<TodoListPage filters="all" />);
    expect(await screen.findByText(/there was an error/i)).toBeInTheDocument();
  });
});
