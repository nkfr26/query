import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { handler } from "../../examples/todos/server.tsx";

const ALICE_ANSWERS_LAST_MS = 50;

const OTHERS_ANSWER_FIRST_MS = 10;

describe("the SSR example's server", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls the API with the URL and cookie of the page request, apart for two at once", async () => {
    const calls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const cookie = request.headers.get("cookie") ?? "";
        calls.push(`${request.url} ${cookie}`);
        await sleep(cookie === "user=alice" ? ALICE_ANSWERS_LAST_MS : OTHERS_ANSWER_FIRST_MS);

        return Response.json([{ id: 1, title: `Todo of ${cookie}`, done: false }]);
      })
    );

    const pages = await Promise.all(
      [
        new Request("https://alice.example/todos", { headers: { cookie: "user=alice" } }),
        new Request("https://bob.example/todos", { headers: { cookie: "user=bob" } }),
      ].map(async (request) => {
        const response = await handler(request);

        return await response.text();
      })
    );

    expect(calls).toStrictEqual([
      "https://alice.example/api/todos?filters=all user=alice",
      "https://bob.example/api/todos?filters=all user=bob",
    ]);

    for (const [page, user] of [
      [pages[0] ?? "", "alice"],
      [pages[1] ?? "", "bob"],
    ] as const) {
      const boundary = page.indexOf('<div hidden id="S:0">');

      expect(page.slice(0, boundary)).toContain(String.raw`\"title\":\"Todo of user=${user}\"`);
      expect(page.slice(boundary)).toContain(`Todo of user=${user}`);
      expect(page).not.toContain(user === "alice" ? "bob" : "alice");
    }
  });
});
