import { createRootRoute, HeadContent, Outlet, Scripts, useLocation } from "@tanstack/react-router";
import { i18nProvider } from "fumadocs-ui/i18n";
import { RootProvider } from "fumadocs-ui/provider/tanstack";

import { SearchDialog } from "../components/search-dialog.tsx";
import { parsePath, translations } from "../lib/i18n.ts";

import appCss from "../styles/app.css?url";
import japaneseFontCss from "../styles/japanese-font.css?url";

function RootComponent() {
  const { locale } = useLocation({
    select: ({ pathname }) => {
      return parsePath(pathname);
    },
  });

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        <HeadContent />
        {locale === "ja" ? (
          <link rel="stylesheet" href={japaneseFontCss} precedence="default" />
        ) : null}
      </head>
      <body className="flex min-h-screen flex-col">
        <RootProvider i18n={i18nProvider(translations, locale)} search={{ SearchDialog }}>
          <Outlet />
        </RootProvider>
        <Scripts />
      </body>
    </html>
  );
}

export const Route = createRootRoute({
  head: () => {
    return {
      meta: [
        { charSet: "utf-8" },
        { name: "viewport", content: "width=device-width, initial-scale=1" },
        { title: "@nkfr26/query" },
      ],
      links: [
        { rel: "stylesheet", href: appCss },
        { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      ],
    };
  },
  component: RootComponent,
});
