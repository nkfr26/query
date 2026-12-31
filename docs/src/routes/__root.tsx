import {
  ClientOnly,
  createRootRoute,
  HeadContent,
  Outlet,
  Scripts,
  useLocation,
} from "@tanstack/react-router";
import { i18nProvider } from "fumadocs-ui/i18n";
import { RootProvider } from "fumadocs-ui/provider/tanstack";

import { SearchDialog } from "../components/search-dialog.tsx";
import { parsePath, translations } from "../lib/i18n.ts";
import type { Locale } from "../lib/i18n.ts";

import appCss from "../styles/app.css?url";
import japaneseFontCss from "../styles/japanese-font.css?url";

const descriptions: Record<Locale, string> = {
  en: "Data fetching for Async React",
  ja: "Async React のためのデータ取得ライブラリ",
};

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
        {/* This provider only renders the next-themes script, which must run before the first paint. */}
        <ClientOnly
          fallback={<RootProvider search={{ enabled: false }} theme={{ hotKey: false }} />}
        >
          {null}
        </ClientOnly>
        {locale === "ja" ? (
          <link rel="stylesheet" href={japaneseFontCss} precedence="default" />
        ) : null}
      </head>
      <body className="flex min-h-screen flex-col">
        <RootProvider
          i18n={i18nProvider(translations, locale)}
          search={{ SearchDialog }}
          theme={{ enabled: false }}
        >
          <Outlet />
        </RootProvider>
        <Scripts />
      </body>
    </html>
  );
}

export const Route = createRootRoute({
  head: ({ matches }) => {
    const description = descriptions[parsePath(matches.at(-1)?.pathname ?? "/").locale];

    return {
      meta: [
        { charSet: "utf-8" },
        { name: "viewport", content: "width=device-width, initial-scale=1" },
        { title: "@nkfr26/query" },
        { name: "description", content: description },
        { property: "og:type", content: "website" },
        { property: "og:title", content: "@nkfr26/query" },
        { property: "og:description", content: description },
        { name: "twitter:card", content: "summary_large_image" },
      ],
      links: [
        { rel: "stylesheet", href: appCss },
        { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      ],
    };
  },
  component: RootComponent,
});
