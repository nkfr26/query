import { setupWorker } from "msw/browser";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { TodoListPage } from "../../examples/todos/todo-list-page.tsx";
import { QueryProvider } from "../../src/index.ts";
import { changes, CommitLog, mount } from "../support/mount.tsx";
import { describeTodo, todosHandlers } from "../support/todos-server.ts";

vi.mock(import("../../examples/todos/api.ts"), async (importOriginal) => {
  const mod = await importOriginal();

  return { ...mod, api: mod.api.extend({ retry: 0 }) };
});

const worker = setupWorker(...todosHandlers([{ id: 1, title: "Do Laundry", done: false }]));

describe("ToggleTodoButton in Chromium", () => {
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

  it("toggles at once as unconfirmed, then shows the server's todo, opaque, without going back", async () => {
    const log: string[] = [];
    mount(
      <QueryProvider client={makeQueryClient()}>
        <CommitLog log={log} selector="li" describe={describeTodo}>
          <TodoListPage filters="all" />
        </CommitLog>
      </QueryProvider>
    );
    await expect.element(page.getByRole("button", { name: "Mark as done" })).toBeInTheDocument();

    await page.getByRole("button", { name: "Mark as done" }).click();

    await expect.element(page.getByRole("button", { name: "Mark as open" })).toBeInTheDocument();
    await expect
      .poll(() => {
        return log.at(-1);
      })
      .toBe("Do Laundry (Mark as open)");
    expect(
      changes(
        log.filter((line) => {
          return line !== "";
        })
      )
    ).toStrictEqual([
      "Do Laundry (Mark as done)",
      "Do Laundry (Mark as open, unconfirmed)",
      "Do Laundry (Mark as open)",
    ]);
  });
});
