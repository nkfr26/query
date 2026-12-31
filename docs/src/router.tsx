import { createRouter } from "@tanstack/react-router";

import { routeTree } from "./routeTree.gen.ts";

export function getRouter() {
  const router = createRouter({ routeTree, defaultPreload: "intent", scrollRestoration: true });

  // After hydration, TanStack Router scrolls to the top even if the reader has already scrolled.
  // Remove this when a release contains https://github.com/TanStack/router/pull/9416.
  router._scroll.n = false;

  return router;
}
