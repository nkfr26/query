/* oxlint-disable vitest/consistent-test-it, vitest/require-hook, vitest/require-top-level-describe, vitest/padding-around-after-all-blocks, vitest/prefer-expect-resolves, require-unicode-regexp, anti-slop/require-readable-spacing -- kept as written in SPEC.md */
import { act, render, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { ReactElement } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { TodoListPage } from "../../examples/todos/todo-list-page.tsx";
import { QueryProvider } from "../../src/index.ts";
import "../support/setup.ts";

vi.mock(import("../../examples/todos/api.ts"), async (importOriginal) => {
  const mod = await importOriginal();
  return { ...mod, api: mod.api.extend({ retry: 0 }) };
});

export const server = setupServer(
  http.get("*/todos", () => {
    return HttpResponse.json([{ id: 1, title: "Do Laundry", done: false }]);
  })
);

beforeAll(() => {
  server.listen();
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => {
  server.close();
});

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
