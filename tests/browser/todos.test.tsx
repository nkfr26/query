import { http, HttpResponse } from "msw";
import { setupWorker } from "msw/browser";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { TodoListPage } from "../../examples/todos/todo-list-page.tsx";
import { QueryProvider } from "../../src/index.ts";
import { mount } from "../support/mount.tsx";

vi.mock(import("../../examples/todos/api.ts"), async (importOriginal) => {
  const mod = await importOriginal();

  return { ...mod, api: mod.api.extend({ retry: 0 }) };
});

const worker = setupWorker(
  http.get("*/api/todos", () => {
    return HttpResponse.json([{ id: 1, title: "Do Laundry", done: false }]);
  })
);

describe("TodoListPage in Chromium", () => {
  beforeAll(async () => {
    await worker.start({
      quiet: true,
      onUnhandledFrame: "bypass",
      serviceWorker: { url: "/mockServiceWorker.generated.js" },
    });
  });

  afterEach(() => {
    worker.resetHandlers();
  });

  afterAll(async () => {
    await worker.stop();
  });

  it("shows the list", async () => {
    mount(
      <QueryProvider client={makeQueryClient()}>
        <TodoListPage filters="all" />
      </QueryProvider>
    );

    await expect.element(page.getByText(/Do Laundry/u)).toBeInTheDocument();
  });

  it("shows the error, and shows the list after Try again", async () => {
    worker.use(
      http.get("*/api/todos", () => {
        return HttpResponse.error();
      })
    );
    mount(
      <QueryProvider client={makeQueryClient()}>
        <TodoListPage filters="all" />
      </QueryProvider>
    );

    await expect.element(page.getByText(/there was an error/iu)).toBeInTheDocument();

    worker.resetHandlers();
    await page.getByRole("button", { name: "Try again" }).click();

    await expect.element(page.getByText(/Do Laundry/u)).toBeInTheDocument();
    expect(navigator.userAgent).toContain("Chrome");
  });
});
