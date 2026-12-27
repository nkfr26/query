import { createFileRoute, Outlet, useLocation } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { staticFunctionMiddleware } from "@tanstack/start-static-server-functions";
import { useFumadocsLoader } from "fumadocs-core/source/client";
import { DocsLayout } from "fumadocs-ui/layouts/notebook";
import { SidebarTrigger } from "fumadocs-ui/layouts/notebook/slots/sidebar";
import { PanelLeft } from "lucide-react";

import { Header, iconButtonStyle } from "../components/header.tsx";
import { parsePath } from "../lib/i18n.ts";
import { source } from "../lib/source.ts";

const loadPageTrees = createServerFn({ method: "GET" })
  .middleware([staticFunctionMiddleware])
  .handler(async () => {
    const [en, ja] = await Promise.all([
      source.serializePageTree(source.getPageTree("en")),
      source.serializePageTree(source.getPageTree("ja")),
    ]);

    return { en, ja };
  });

function DocsHeader() {
  return (
    <Header className="layout:[--fd-header-height:--spacing(14)] top-(--fd-docs-row-1) col-span-full row-start-1 contain-inline-size">
      <SidebarTrigger className={`md:hidden ${iconButtonStyle}`}>
        <PanelLeft />
      </SidebarTrigger>
    </Header>
  );
}

function Docs() {
  const { locale } = useLocation({
    select: ({ pathname }) => {
      return parsePath(pathname);
    },
  });

  const pageTree = useFumadocsLoader(Route.useLoaderData())[locale];

  return (
    <DocsLayout
      tree={pageTree}
      nav={{ mode: "top" }}
      sidebar={{ collapsible: false }}
      slots={{ header: DocsHeader, languageSelect: false, themeSwitch: false }}
    >
      <Outlet />
    </DocsLayout>
  );
}

export const Route = createFileRoute("/_docs")({
  component: Docs,
  loader: async () => {
    return await loadPageTrees();
  },
  staleTime: Infinity,
});
