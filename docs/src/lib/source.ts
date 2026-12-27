import { llms, loader } from "fumadocs-core/source";
import { defineDocs } from "fumadocs-mdx/macro";

import { i18n } from "./i18n.ts";

const docs = defineDocs({
  dir: "content",
  docs: { postprocess: { includeProcessedMarkdown: { headingIds: false, output: "string" } } },
});

export const docsClient = docs.client();

export const source = loader(docs.toFumadocsSource(), {
  baseUrl: "/",
  i18n,
  pageTree: {
    transformers: [
      {
        root: (node) => {
          return { ...node, name: "" };
        },
      },
    ],
  },
});

const docsLlms = llms(source, {
  renderPage: async (page) => {
    return `# ${page.data.title}\n\n${await page.data.getText("processed")}`;
  },
});

export async function serveMarkdown({ request }: { request: Request }): Promise<Response> {
  const path = new URL(request.url).pathname.replace(/\/$/u, "");
  const file = await docsLlms.serve(path, path.endsWith(".txt") ? "en" : undefined);

  return file ?? new Response(null, { status: 404 });
}
