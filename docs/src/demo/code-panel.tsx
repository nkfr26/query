import { useId, useState } from "react";

import type { Locale } from "../lib/i18n.ts";
import { useLocale } from "../lib/use-locale.ts";
import type { CodeLine, Mark } from "./code.ts";

export type Phase = "loading" | "loaded" | "predicted" | "refetching" | "reverted";

const texts = {
  en: { expand: "Show all code", collapse: "Show less" },
  ja: { expand: "コード全体を見る", collapse: "閉じる" },
} satisfies Record<Locale, { expand: string; collapse: string }>;

const excerptLength = 7;

const linesBeforeMark = 2;

const marks = {
  loading: "loading",
  loaded: "loaded",
  predicted: "optimistic",
  refetching: "optimistic",
  reverted: "optimistic",
} satisfies Record<Phase, Mark>;

const markStyles = {
  loading: "border-confirmed bg-confirmed-soft",
  loaded: "border-confirmed bg-confirmed-soft",
  predicted: "border-predicted bg-predicted-soft",
  refetching: "border-predicted bg-predicted-soft",
  reverted: "border-transparent",
} satisfies Record<Phase, string>;

export function CodePanel({ lines, phase }: { lines: CodeLine[]; phase: Phase }) {
  const [isExpanded, setIsExpanded] = useState(false);
  const id = useId();
  const { expand, collapse } = texts[useLocale()];

  const markStart = lines.findIndex(({ mark }) => {
    return mark === marks[phase];
  });

  const excerptStart = Math.max(markStart - linesBeforeMark, 0);
  const indent = isExpanded ? 0 : (lines[excerptStart]?.text.search(/\S/u) ?? 0);

  return (
    <div className="bg-fd-card flex min-w-0 flex-col">
      <pre
        id={id}
        className={`shiki overflow-x-auto py-4 text-xs/[1.75] ${isExpanded ? "" : "max-md:text-[min(0.75rem,2.6vw)]"}`}
      >
        <code>
          {lines.map((line) => {
            const isHidden =
              !isExpanded && (line.id < excerptStart || line.id >= excerptStart + excerptLength);

            const isMarked = line.mark === marks[phase];

            return (
              <span
                key={line.id}
                className={`block w-max min-w-full border-s-3 px-4 transition-colors max-md:-indent-(--indent) ${isMarked ? markStyles[phase] : "border-transparent"} ${isHidden ? "max-md:hidden" : ""}`}
                style={{ "--indent": `${indent}ch` }}
              >
                {line.tokens.length === 0 ? "\n" : null}
                {line.tokens.map(({ id: tokenId, text, light, dark }) => {
                  return (
                    <span key={tokenId} style={{ "--shiki-light": light, "--shiki-dark": dark }}>
                      {text}
                    </span>
                  );
                })}
              </span>
            );
          })}
        </code>
      </pre>
      <button
        type="button"
        aria-controls={id}
        aria-expanded={isExpanded}
        className="text-fd-muted-foreground hover:text-fd-foreground cursor-pointer border-t p-2 text-sm md:hidden"
        onClick={() => {
          setIsExpanded(!isExpanded);
        }}
      >
        {isExpanded ? collapse : expand}
      </button>
    </div>
  );
}
