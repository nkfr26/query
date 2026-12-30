import { Link } from "fumadocs-core/link";
import { useI18n } from "fumadocs-ui/contexts/i18n";
import { useSearchContext } from "fumadocs-ui/contexts/search";
import { DocsBody, DocsPage, DocsTitle } from "fumadocs-ui/layouts/notebook/page";

import { toPath } from "../lib/i18n.ts";
import type { Locale } from "../lib/i18n.ts";

const texts = {
  en: {
    title: "Page not found",
    description: "There is no page at this address. Check the URL, or search for the page.",
    start: "Getting started",
    search: "Search",
  },
  ja: {
    title: "ページが見つかりません",
    description: "この URL\u{A0}のページはありません。URL\u{A0}を確認するか、検索してください。",
    start: "はじめに",
    search: "検索",
  },
} satisfies Record<Locale, Record<"title" | "description" | "start" | "search", string>>;

export function NotFound() {
  const locale = useI18n().locale === "ja" ? "ja" : "en";
  const { setOpenSearch } = useSearchContext();
  const text = texts[locale];

  return (
    <DocsPage>
      <DocsTitle>{text.title}</DocsTitle>
      <DocsBody>
        <p>{text.description}</p>
        <div className="not-prose flex gap-3 text-sm">
          <Link
            href={toPath(locale, "/getting-started")}
            className="bg-fd-foreground text-fd-background rounded-md px-4 py-2 font-semibold transition-opacity hover:opacity-85"
          >
            {text.start}
          </Link>
          <button
            type="button"
            className="bg-fd-card hover:bg-fd-accent hover:text-fd-accent-foreground cursor-pointer rounded-md border px-4 py-2 transition-colors"
            onClick={() => {
              setOpenSearch(true);
            }}
          >
            {text.search}
          </button>
        </div>
      </DocsBody>
    </DocsPage>
  );
}
