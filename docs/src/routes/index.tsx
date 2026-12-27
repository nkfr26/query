import { createFileRoute } from "@tanstack/react-router";

import { Home } from "../components/home.tsx";
import { loadCode } from "../demo/code.ts";

function Page() {
  return <Home lines={Route.useLoaderData()} locale="en" />;
}

export const Route = createFileRoute("/")({
  component: Page,
  loader: async () => {
    return await loadCode();
  },
  staleTime: Infinity,
});
