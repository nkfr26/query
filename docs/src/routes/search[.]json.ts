import { createFileRoute } from "@tanstack/react-router";
import { createFromSource } from "fumadocs-core/search/server";

import { source } from "../lib/source.ts";

const search = createFromSource(source);

export const Route = createFileRoute("/search.json")({
  server: {
    handlers: {
      GET: async () => {
        return await search.staticGET();
      },
    },
  },
});
