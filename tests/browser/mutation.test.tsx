import { setupWorker } from "msw/browser";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { TodoListPage } from "../../examples/todos/todo-list-page.tsx";
import { QueryProvider } from "../../src/index.ts";
import { CommitLog, mount } from "../support/mount.tsx";
import { afterPending, describeTodo, todosHandlers } from "../support/todos-server.ts";

vi.mock(import("../../examples/todos/api.ts"), async (importOriginal) => {
  const mod = await importOriginal();

  return { ...mod, api: mod.api.extend({ retry: 0 }) };
});

const worker = setupWorker(...todosHandlers([{ id: 1, title: "Do Laundry", done: false }]));

describe("AddTodoForm in Chromium", () => {
  beforeAll(async () => {
    await worker.start({
      quiet: true,
      onUnhandledFrame: "bypass",
      serviceWorker: { url: "/mockServiceWorker.generated.js" },
    });
  });

  afterAll(async () => {
    await worker.stop();
  });

  it("enables the button in the same commit that shows the new todo", async () => {
    const log: string[] = [];
    mount(
      <QueryProvider client={makeQueryClient()}>
        <CommitLog log={log} selector="form button, li" describe={describeTodo}>
          <TodoListPage filters="all" />
        </CommitLog>
      </QueryProvider>
    );
    await expect.element(page.getByText(/Do Laundry/u)).toBeInTheDocument();

    await page.getByRole("textbox").fill("Buy Milk");
    await page.getByRole("button", { name: "Create Todo" }).click();

    await expect.element(page.getByRole("button", { name: "Create Todo" })).toBeEnabled();
    expect(log).toContain(
      "Adding todo... | Do Laundry (Mark as done) | Buy Milk (Mark as done, unconfirmed)"
    );
    expect(afterPending(log)).toBe(
      "Create Todo | Do Laundry (Mark as done) | Buy Milk (Mark as done)"
    );
  });
});
