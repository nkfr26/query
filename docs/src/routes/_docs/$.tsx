import { createFileRoute, notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { staticFunctionMiddleware } from "@tanstack/start-static-server-functions";
import {
  DocsBody,
  DocsPage,
  DocsTitle,
  MarkdownCopyButton,
} from "fumadocs-ui/layouts/notebook/page";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { Suspense, use } from "react";

import { FetchOrder } from "../../components/fetch-order.tsx";
import { NotFound } from "../../components/not-found.tsx";
import { OptimisticTimeline } from "../../components/optimistic-timeline.tsx";
import { ScopeTree } from "../../components/scope-tree.tsx";
import { Table } from "../../components/table.tsx";
import { parsePath } from "../../lib/i18n.ts";
import { docsClient, source } from "../../lib/source.ts";

const loadPage = createServerFn({ method: "GET" })
  .validator((path: string) => {
    return path;
  })
  .middleware([staticFunctionMiddleware])
  .handler(({ data }) => {
    const { locale, slugs } = parsePath(data);
    const page = source.getPage(slugs, locale);

    if (page === undefined) {
      throw new Error(`unknown page: ${data}`);
    }

    return { path: page.path, title: page.data.title, markdownUrl: `${page.url}.md` };
  });

interface PageData {
  path: string;
  title: string;
  markdownUrl: string;
}

function Content({ path, title, markdownUrl }: PageData) {
  const page = docsClient.getPage(path);

  if (page === undefined) {
    throw new Error(`unknown page: ${path}`);
  }

  const { toc } = use(page.load());
  const Mdx = page.body;

  return (
    <DocsPage toc={toc}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <DocsTitle>{title}</DocsTitle>
        <MarkdownCopyButton type="button" markdownUrl={markdownUrl} />
      </div>
      <DocsBody>
        <Mdx
          components={{
            ...defaultMdxComponents,
            table: Table,
            FetchOrder,
            OptimisticTimeline,
            ScopeTree,
          }}
        />
      </DocsBody>
    </DocsPage>
  );
}

function Page() {
  const page = Route.useLoaderData();

  return (
    <Suspense>
      <Content {...page} />
    </Suspense>
  );
}

export const Route = createFileRoute("/_docs/$")({
  component: Page,
  notFoundComponent: NotFound,
  loader: async ({ params }) => {
    const path = params._splat ?? "";
    const { locale, slugs } = parsePath(path);
    const page = docsClient.getPage(`${slugs.join("/")}${locale === "ja" ? ".ja" : ""}.mdx`);

    if (page === undefined) {
      // TanStack Router documents `throw notFound()`, and notFound() returns a plain object.
      // oxlint-disable-next-line typescript/only-throw-error
      throw notFound();
    }

    const [data] = await Promise.all([loadPage({ data: path }), page.preload()]);

    return data;
  },
  head: ({ loaderData }) => {
    if (loaderData === undefined) {
      return {};
    }

    const title = `${loaderData.title} | @nkfr26/query`;

    return {
      meta: [{ title }, { property: "og:title", content: title }],
      links: [{ rel: "alternate", type: "text/markdown", href: loaderData.markdownUrl }],
    };
  },
});
