import { createFileRoute } from "@tanstack/react-router";

import { Home } from "../../components/home.tsx";
import { loadCode } from "../../demo/code.ts";

function Page() {
  return <Home lines={Route.useLoaderData()} locale="ja" />;
}

export const Route = createFileRoute("/ja/")({
  component: Page,
  loader: async () => {
    return await loadCode();
  },
  staleTime: Infinity,
});
