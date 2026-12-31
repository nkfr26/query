import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/todos/$id")({
  server: {
    handlers: {
      GET: ({ params }) =>
        Response.json({ id: Number(params.id), title: "Do Laundry", done: false }),
    },
  },
});
