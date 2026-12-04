import { delay, http, HttpResponse } from "msw";
import { setupWorker } from "msw/browser";
import { Suspense } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { makeQueryClient } from "../../examples/todos/api.ts";
import { Projects } from "../../examples/todos/projects.tsx";
import { QueryProvider } from "../../src/index.ts";
import { changes, CommitLog, mount } from "../support/mount.tsx";

vi.mock(import("../../examples/todos/api.ts"), async (importOriginal) => {
  const mod = await importOriginal();

  return { ...mod, api: mod.api.extend({ retry: 0 }) };
});

const PAGE_SIZE = 3;

const LAST_CURSOR = 3;

const worker = setupWorker(
  http.get("*/api/projects", async ({ request }) => {
    const cursor = Number(new URL(request.url).searchParams.get("cursor"));
    await delay(50);

    return HttpResponse.json({
      data: Array.from({ length: PAGE_SIZE }, (_, index) => {
        const id = cursor * PAGE_SIZE + index;

        return { id, name: `Project ${id}` };
      }),
      nextCursor: cursor < LAST_CURSOR ? cursor + 1 : undefined,
    });
  })
);

function screen(pages: number, button: string): string {
  const projects = Array.from({ length: pages * PAGE_SIZE }, (_, id) => {
    return `Project ${id}`;
  });

  return [...projects, button].join(" | ");
}

function textOf(element: HTMLElement): string {
  return element.textContent;
}

async function loadMore(pages: number) {
  const button = page.getByRole("button", { name: "Load More" });
  await expect.element(button).toBeEnabled();
  await button.click();
  await expect.element(page.getByText(`Project ${pages * PAGE_SIZE - 1}`)).toBeVisible();
}

describe("Projects in Chromium", () => {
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

  it("has four pages after Load More is pressed three times, showing the current pages while loading", async () => {
    const log: string[] = [];
    mount(
      <QueryProvider client={makeQueryClient()}>
        <CommitLog log={log} selector="p, button" describe={textOf}>
          <Suspense fallback={<p>Loading...</p>}>
            <Projects />
          </Suspense>
        </CommitLog>
      </QueryProvider>
    );

    await loadMore(2);
    await loadMore(3);
    await loadMore(4);

    await expect.element(page.getByRole("button", { name: "Nothing more to load" })).toBeDisabled();
    expect(changes(log)).toStrictEqual([
      "Loading...",
      screen(1, "Load More"),
      screen(1, "Loading more..."),
      screen(2, "Load More"),
      screen(2, "Loading more..."),
      screen(3, "Load More"),
      screen(3, "Loading more..."),
      screen(4, "Nothing more to load"),
    ]);
  });
});
