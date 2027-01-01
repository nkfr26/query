import { useLocation } from "@tanstack/react-router";
import { useRouter } from "fumadocs-core/framework";
import { Link } from "fumadocs-core/link";
import { useSearchContext } from "fumadocs-ui/contexts/search";
import { RootProvider, useTheme } from "fumadocs-ui/provider/base";
import { Languages, Moon, Search, Sun } from "lucide-react";
import type { ReactNode } from "react";

import { parsePath, toPath } from "../lib/i18n.ts";
import type { Locale } from "../lib/i18n.ts";
import { Logo } from "./logo.tsx";

const texts = {
  en: {
    home: "Home",
    guides: "Guides",
    search: "Search",
    language: "日本語",
    theme: "Toggle theme",
  },
  ja: {
    home: "ホーム",
    guides: "ガイド",
    search: "検索",
    language: "English",
    theme: "テーマを切り替える",
  },
} satisfies Record<Locale, Record<"home" | "guides" | "search" | "language" | "theme", string>>;

function linkStyle(isCurrent: boolean) {
  return `text-sm transition-colors ${isCurrent ? "text-fd-primary" : "text-fd-muted-foreground hover:text-predicted-text"}`;
}

export const iconButtonStyle =
  "relative grid size-8 sm:size-9 cursor-pointer place-items-center rounded-md text-fd-muted-foreground transition-colors hover:bg-fd-accent hover:text-fd-accent-foreground [&_svg]:size-4.75 pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-3";

function findCurrentHeading() {
  const headings = document.querySelectorAll("#nd-page :is(h2, h3, h4)[id]");

  return [...headings].findLast((heading) => {
    const scrollMargin = Number(getComputedStyle(heading).scrollMarginTop.replace("px", ""));

    return Math.floor(heading.getBoundingClientRect().top) <= scrollMargin;
  });
}

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

function ThemeButton({ label }: { label: string }) {
  const { resolvedTheme, systemTheme, setTheme } = useTheme();

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={iconButtonStyle}
      onClick={() => {
        const theme = resolvedTheme === "dark" ? "light" : "dark";
        setTheme(theme === systemTheme ? "system" : theme);
      }}
    >
      <Sun className="dark:hidden" />
      <Moon className="hidden dark:block" />
    </button>
  );
}

export function Header({ children, className = "" }: { children?: ReactNode; className?: string }) {
  const { pathname } = useLocation();
  const { locale, slugs } = parsePath(pathname);
  const { setOpenSearch } = useSearchContext();
  const router = useRouter();
  const text = texts[locale];
  const isApi = slugs[0] === "api";
  const isGuide = slugs.length > 0 && !isApi;
  const otherLocale = locale === "en" ? "ja" : "en";
  const otherPath = toPath(otherLocale, `/${slugs.join("/")}`);

  return (
    <header className={`bg-fd-background/80 sticky z-20 border-b backdrop-blur-sm ${className}`}>
      <div className="mx-auto flex h-14 max-w-[97rem] items-center gap-4 px-4 md:px-6">
        <Link href={toPath(locale, "/")} aria-label={text.home}>
          <Logo className="size-6.5" />
        </Link>
        <nav className={`flex gap-4 ${children === undefined ? "" : "max-md:hidden"}`}>
          <Link
            href={toPath(locale, "/getting-started")}
            aria-current={isGuide}
            className={linkStyle(isGuide)}
          >
            {text.guides}
          </Link>
          <Link href={toPath(locale, "/api")} aria-current={isApi} className={linkStyle(isApi)}>
            API
          </Link>
        </nav>
        <div className="ms-auto -me-2 flex">
          <button
            type="button"
            aria-label={text.search}
            aria-keyshortcuts="Control+K Meta+K"
            title={`${text.search} (Ctrl K / ⌘K)`}
            className={iconButtonStyle}
            onClick={() => {
              setOpenSearch(true);
            }}
          >
            <Search />
          </button>
          <Link
            href={otherPath}
            hrefLang={otherLocale}
            lang={otherLocale}
            aria-label={text.language}
            title={text.language}
            className={iconButtonStyle}
            onClick={(event) => {
              const heading = findCurrentHeading();
              const isNewTab = event.ctrlKey || event.metaKey || event.shiftKey;

              if (heading !== undefined && !isNewTab) {
                event.preventDefault();
                void router.push(`${otherPath}#${heading.id}`);
              }
            }}
          >
            <Languages />
          </Link>
          {/*
            If the saved theme differs from the OS theme, next-themes updates its context right after
            hydration. If the provider contained the page, React would replace a page body that is
            still loading with an empty fallback.
            The script type stops React's warning about a script tag that it creates in the browser.
          */}
          <RootProvider
            search={{ enabled: false }}
            theme={{ scriptProps: { type: "application/json" } }}
          >
            <ThemeButton label={text.theme} />
          </RootProvider>
          <Link
            href="https://github.com/nkfr26/query"
            aria-label="GitHub"
            title="GitHub"
            className={iconButtonStyle}
          >
            <GitHubIcon />
          </Link>
          {children}
        </div>
      </div>
    </header>
  );
}
