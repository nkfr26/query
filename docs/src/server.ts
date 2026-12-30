import handler, { createServerEntry } from "@tanstack/react-start/server-entry";

export default createServerEntry({
  async fetch(request) {
    const response = await handler.fetch(request);

    // The prerender rejects a page with status 404, and the host sends `404.html` with that status.
    return response.status === 404 && new URL(request.url).pathname.endsWith("/404")
      ? new Response(response.body, { headers: response.headers })
      : response;
  },
});
