/* oxlint-disable vitest/require-hook, vitest/padding-around-after-all-blocks, anti-slop/require-readable-spacing -- kept as written in SPEC.md */
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, vi } from "vite-plus/test";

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
