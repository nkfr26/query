import { createFileRoute, Outlet } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { staticFunctionMiddleware } from "@tanstack/start-static-server-functions";
import { useFumadocsLoader } from "fumadocs-core/source/client";
import { DocsLayout } from "fumadocs-ui/layouts/notebook";
import { SidebarTrigger } from "fumadocs-ui/layouts/notebook/slots/sidebar";
import { PanelLeft } from "lucide-react";
import type { ReactNode } from "react";

import { Header, iconButtonStyle } from "../components/header.tsx";
import { NotFound } from "../components/not-found.tsx";
import { source } from "../lib/source.ts";
import { useLocale } from "../lib/use-locale.ts";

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

function Docs({ children }: { children: ReactNode }) {
  const locale = useLocale();
  const pageTree = useFumadocsLoader(Route.useLoaderData())[locale];

  return (
    <DocsLayout
      tree={pageTree}
      nav={{ mode: "top" }}
      sidebar={{ collapsible: false }}
      slots={{ header: DocsHeader, languageSelect: false, themeSwitch: false }}
    >
      {children}
    </DocsLayout>
  );
}

export const Route = createFileRoute("/_docs")({
  component: () => {
    return (
      <Docs>
        <Outlet />
      </Docs>
    );
  },
  notFoundComponent: () => {
    return (
      <Docs>
        <NotFound />
      </Docs>
    );
  },
  loader: async () => {
    return await loadPageTrees();
  },
  staleTime: Infinity,
});
