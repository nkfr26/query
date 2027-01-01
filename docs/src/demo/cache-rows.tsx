import type { ReactNode } from "react";

import { useQuery } from "../../../src/index.ts";
import { confirmedStyle, emptyStyle, predictedStyle } from "../lib/cell-styles.ts";
import { useLocale } from "../lib/use-locale.ts";
import { itemQueries } from "./items.ts";

const texts = {
  en: {
    screen: "Screen",
    cache: "Cache",
    loading: "Loading",
    empty: "Empty",
    predicted: "Predicted: ",
    toCount: (count: number) => {
      return count === 1 ? "1 item" : `${count} items`;
    },
  },
  ja: {
    screen: "画面",
    cache: "キャッシュ",
    loading: "読み込み中",
    empty: "空",
    predicted: "予測 ",
    toCount: (count: number) => {
      return `${count}件`;
    },
  },
};

function Rows({ screen, cache }: { screen: ReactNode; cache: ReactNode }) {
  const text = texts[useLocale()];

  return (
    <div className="mt-5 grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 border-t pt-5 text-xs">
      <span className="font-semibold">{text.screen}</span>
      {screen}
      <span className="font-semibold">{text.cache}</span>
      {cache}
    </div>
  );
}

export function EmptyCacheRows() {
  const { loading, empty } = texts[useLocale()];

  return (
    <Rows
      screen={<span className={emptyStyle}>{loading}</span>}
      cache={<span className={emptyStyle}>{empty}</span>}
    />
  );
}

export function CacheRows() {
  const { predicted, toCount } = texts[useLocale()];
  const { data, confirmed } = useQuery(itemQueries.list());
  const isPredicted = data !== confirmed;

  return (
    <Rows
      screen={
        <span className={isPredicted ? predictedStyle : confirmedStyle}>
          {isPredicted ? predicted : null}
          {toCount(data.length)}
        </span>
      }
      cache={<span className={confirmedStyle}>{toCount(confirmed.length)}</span>}
    />
  );
}
