import { RotateCcw } from "lucide-react";
import { Suspense, useLayoutEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";

import { QueryProvider, useIsFetching, useQuery } from "../../../src/index.ts";
import type { Locale } from "../lib/i18n.ts";
import { CacheRows, EmptyCacheRows } from "./cache-rows.tsx";
import { CodePanel } from "./code-panel.tsx";
import type { Phase } from "./code-panel.tsx";
import type { CodeLine } from "./code.ts";
import { Items } from "./item-list.tsx";
import { client, itemQueries, restart } from "./items.ts";

const texts = {
  en: {
    reload: "Reset and reload",
    loading: "Suspense shows the fallback until the data arrives.",
    loaded: "When ItemList renders, data always has a value.",
    predicted: "The item disappears before the server replies.",
    refetching: "The server deleted the item, so the list is refetching.",
    reverted:
      "The server rejected the delete, so the item came back. ItemList has no code to restore it.",
  },
  ja: {
    reload: "最初から読み込む",
    loading: "データが届くまで Suspense\u{A0}の fallback\u{A0}を表示します。",
    loaded: "ItemList\u{A0}が描画されるとき、data\u{A0}には必ず値があります。",
    predicted: "サーバーの返事を待たずに項目が画面から消えます。",
    refetching: "サーバーが項目を削除したので、一覧を再取得しています。",
    reverted:
      "サーバーが削除を拒否したので、項目が元に戻りました。項目を戻す処理は ItemList\u{A0}に書いていません。",
  },
} satisfies Record<Locale, Record<Phase | "reload", string>>;

const noteStyles = {
  loading: "border-confirmed",
  loaded: "border-confirmed",
  predicted: "border-predicted",
  refetching: "border-predicted",
  reverted: "border-reverted",
} satisfies Record<Phase, string>;

type OnChange = Dispatch<SetStateAction<Phase>>;

function WatchLoading({ onChange }: { onChange: OnChange }) {
  useLayoutEffect(() => {
    onChange("loading");
  }, [onChange]);

  return null;
}

function WatchItems({ onChange }: { onChange: OnChange }) {
  const { data, confirmed } = useQuery(itemQueries.list());
  const isFetching = useIsFetching(itemQueries.list());
  const previousRef = useRef({ count: data.length, isFetching });

  useLayoutEffect(() => {
    const previous = previousRef.current;
    previousRef.current = { count: data.length, isFetching };

    onChange((phase) => {
      if (phase === "loading") {
        return "loaded";
      }

      if (data.length > previous.count) {
        return "reverted";
      }

      if (phase === "reverted" && data.length === previous.count) {
        return phase;
      }

      if (data === confirmed) {
        return "loaded";
      }

      if (data.length < previous.count) {
        return "predicted";
      }

      return isFetching && !previous.isFetching ? "refetching" : phase;
    });
  }, [data, confirmed, isFetching, onChange]);

  return null;
}

export function Demo({ lines, locale }: { lines: CodeLine[]; locale: Locale }) {
  const [phase, setPhase] = useState<Phase>("loaded");
  const text = texts[locale];

  return (
    <QueryProvider client={client}>
      <div className="grid overflow-hidden rounded-lg border md:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="p-5 max-md:border-b md:order-last md:border-s">
          <div className="mb-1 flex items-center justify-between">
            <h2 className="font-semibold">Your Items</h2>
            <button
              type="button"
              aria-label={text.reload}
              title={text.reload}
              className="text-fd-muted-foreground hover:bg-fd-accent hover:text-fd-accent-foreground relative grid size-8 cursor-pointer place-items-center rounded-md transition-colors pointer-coarse:before:absolute pointer-coarse:before:-inset-1"
              onClick={restart}
            >
              <RotateCcw className="size-4.25" />
            </button>
          </div>
          <ul className="min-h-30 divide-y">
            <Items />
          </ul>
          <Suspense fallback={<WatchLoading onChange={setPhase} />}>
            <WatchItems onChange={setPhase} />
          </Suspense>
          <p
            aria-live="polite"
            className={`mt-4 flex min-h-23 items-center border-s-3 ps-3 text-sm/relaxed text-pretty lg:min-h-18 ${noteStyles[phase]}`}
          >
            {text[phase]}
          </p>
          <Suspense fallback={<EmptyCacheRows locale={locale} />}>
            <CacheRows locale={locale} />
          </Suspense>
        </div>
        <CodePanel lines={lines} phase={phase} locale={locale} />
      </div>
    </QueryProvider>
  );
}
