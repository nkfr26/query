import { createFileRoute } from "@tanstack/react-router";

import { serveMarkdown } from "../lib/source.ts";

export const Route = createFileRoute("/{$}.txt")({ server: { handlers: { GET: serveMarkdown } } });
