import { Link } from "fumadocs-core/link";
import { useCopyButton } from "fumadocs-ui/utils/use-copy-button";
import { Check, Copy } from "lucide-react";
import type { ReactNode } from "react";

import type { CodeLine } from "../demo/code.ts";
import { Demo } from "../demo/demo.tsx";
import { toPath } from "../lib/i18n.ts";
import type { Locale } from "../lib/i18n.ts";
import { Header } from "./header.tsx";
import { Logo } from "./logo.tsx";

const asyncReact = (
  <Link
    href="https://github.com/reactwg/async-react"
    className="decoration-fd-primary underline decoration-2 underline-offset-5 transition-opacity hover:opacity-80"
  >
    Async React
  </Link>
);

const texts = {
  en: {
    tagline: <>Data fetching for {asyncReact}</>,
    start: "Get started",
    copy: "Copy",
    status: "This library is experimental. Its API may change in future releases.",
  },
  ja: {
    tagline: (
      <>
        {asyncReact} のための<span className="inline-block">データ取得ライブラリ</span>
      </>
    ),
    start: "はじめに",
    copy: "コピー",
    status:
      "このライブラリはまだ実験的なものです。今後のリリースで API\u{A0}が変わることがあります。",
  },
} satisfies Record<Locale, Record<"start" | "copy" | "status", string> & { tagline: ReactNode }>;

const installCommand = "npm install @nkfr26/query";

function InstallCommand({ copyLabel }: { copyLabel: string }) {
  const [isCopied, copy] = useCopyButton(async () => {
    await navigator.clipboard.writeText(installCommand);
  });

  return (
    <div className="bg-fd-card flex h-9 items-center gap-2 rounded-md border ps-4 pe-1">
      <code className="whitespace-nowrap">{installCommand}</code>
      <button
        type="button"
        aria-label={copyLabel}
        title={copyLabel}
        className="text-fd-muted-foreground hover:bg-fd-accent hover:text-fd-accent-foreground grid size-7.5 cursor-pointer place-items-center rounded-md transition-colors"
        onClick={copy}
      >
        {isCopied ? <Check className="size-4" /> : <Copy className="size-4" />}
      </button>
    </div>
  );
}

export function Home({ lines, locale }: { lines: CodeLine[]; locale: Locale }) {
  const { tagline, start, copy, status } = texts[locale];

  return (
    <>
      <Header className="top-0" />
      <main className="mx-auto w-full max-w-5xl px-4 pt-14 pb-10 md:px-6 md:pt-20">
        <div className="mb-10 lg:grid lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] lg:items-center">
          <div className="flex flex-col gap-4 border-transparent max-md:border-x max-md:px-5">
            <h1 className="flex items-center gap-2 font-mono text-3xl font-semibold tracking-tight whitespace-nowrap md:gap-4 md:text-5xl">
              <Logo className="size-[1.1em] shrink-0 lg:hidden" />
              @nkfr26/query
            </h1>
            <p className="text-lg/relaxed font-semibold md:text-2xl/relaxed">{tagline}</p>
            <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
              <Link
                href={toPath(locale, "/getting-started")}
                className="bg-fd-foreground text-fd-background rounded-md px-4 py-2 font-semibold transition-opacity hover:opacity-85"
              >
                {start}
              </Link>
              <InstallCommand copyLabel={copy} />
            </div>
            <p className="text-fd-muted-foreground text-xs/relaxed">{status}</p>
          </div>
          <Logo className="size-48 justify-self-center max-lg:hidden" />
        </div>
        <Demo lines={lines} locale={locale} />
        <p
          lang="en"
          className="text-fd-muted-foreground [&_a]:hover:text-fd-foreground mt-2 text-xs/relaxed [&_a]:underline [&_a]:underline-offset-3"
        >
          Adapted from &quot;
          <Link href="https://react.dev/reference/react/useOptimistic#optimistic-delete-with-error-recovery">
            Optimistic delete with error recovery
          </Link>
          &quot; by <Link href="https://react.dev">React</Link>, used under{" "}
          <Link href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</Link>
        </p>
      </main>
    </>
  );
}
