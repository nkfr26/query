import { Link } from "fumadocs-core/link";
import { Check, Copy } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";

import type { CodeLine } from "../demo/code.ts";
import { Demo } from "../demo/demo.tsx";
import { toPath } from "../lib/i18n.ts";
import type { Locale } from "../lib/i18n.ts";
import { useLocale } from "../lib/use-locale.ts";
import { Header } from "./header.tsx";
import { Logo } from "./logo.tsx";

const asyncReact = (
  <Link
    href="https://github.com/reactwg/async-react"
    className="decoration-fd-primary underline decoration-2 underline-offset-5 transition-opacity hover:opacity-80 md:underline-offset-7"
  >
    Async React
  </Link>
);

const texts = {
  en: {
    tagline: <>Data fetching for {asyncReact}</>,
    start: "Get started",
    copy: "Copy",
    copied: "Copied",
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
    copied: "コピーしました",
    status:
      "このライブラリはまだ実験的なものです。今後のリリースで API\u{A0}が変わることがあります。",
  },
} satisfies Record<
  Locale,
  Record<"start" | "copy" | "copied" | "status", string> & { tagline: ReactNode }
>;

const installCommand = "npm install @nkfr26/query";

function InstallCommand({ copy, copied }: { copy: string; copied: string }) {
  const [isCopied, setIsCopied] = useState(false);
  const commandRef = useRef<HTMLElement>(null);
  const label = isCopied ? copied : copy;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(installCommand);
      setIsCopied(true);

      setTimeout(() => {
        setIsCopied(false);
      }, 1500);
    } catch {
      if (commandRef.current !== null) {
        getSelection()?.selectAllChildren(commandRef.current);
      }
    }
  };

  return (
    <div className="bg-fd-card flex h-9 items-center gap-2 rounded-md border ps-4 pe-1">
      <code ref={commandRef} className="whitespace-nowrap">
        {installCommand}
      </code>
      <button
        type="button"
        aria-live="polite"
        title={label}
        className="text-fd-muted-foreground hover:bg-fd-accent hover:text-fd-accent-foreground relative grid size-7.5 cursor-pointer place-items-center rounded-md transition-colors pointer-coarse:before:absolute pointer-coarse:before:-inset-1.5"
        onClick={() => {
          void handleCopy();
        }}
      >
        {isCopied ? <Check className="size-4" /> : <Copy className="size-4" />}
        <span className="sr-only">{label}</span>
      </button>
    </div>
  );
}

export function Home({ lines }: { lines: CodeLine[] }) {
  const locale = useLocale();
  const { tagline, start, copy, copied, status } = texts[locale];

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
              <InstallCommand copy={copy} copied={copied} />
            </div>
            <p className="text-fd-muted-foreground text-xs/relaxed text-pretty">{status}</p>
          </div>
          <Logo className="size-48 justify-self-center max-lg:hidden" />
        </div>
        <Demo lines={lines} />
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
