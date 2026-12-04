import { act, render, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import type { ReactElement } from "react";
import { describe, expect, it } from "vite-plus/test";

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
  it("successful query component", async () => {
    await renderWithClient(<TodoListPage filters="all" />);
    await expect(screen.findByText(/do laundry/iu)).resolves.toBeInTheDocument();
  });

  it("failure query component", async () => {
    server.use(
      http.get("*", () => {
        return HttpResponse.error();
      })
    );
    await renderWithClient(<TodoListPage filters="all" />);
    await expect(screen.findByText(/there was an error/iu)).resolves.toBeInTheDocument();
  });
});
