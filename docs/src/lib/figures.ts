import type { Locale } from "./i18n.ts";

export const figureTexts = {
  en: {
    timeline: {
      press: "Click",
      screen: "Screen",
      cache: "Cache",
      before: "3 todos",
      predicted: "Predicted: 2",
      outcomes: [
        { name: "Success", end: "Refetch ends", after: "2 todos" },
        { name: "Failure", end: "Mutation fails", after: "3 todos" },
      ],
      caption: "The predicted value is not written to the cache.",
    },
    fetchOrder: {
      twice: " twice",
      todo: "Fetch todo",
      labels: "Fetch labels",
      parallel: "Fetch todo and labels in parallel",
      shown: "Shown",
    },
    scopes: { namespace: "Namespace", definition: "Definition", entry: "Entry" },
  },
  ja: {
    timeline: {
      press: "押す",
      screen: "画面",
      cache: "キャッシュ",
      before: "3件",
      predicted: "予測 2件",
      outcomes: [
        { name: "成功", end: "再取得が終わる", after: "2件" },
        { name: "失敗", end: "失敗が返る", after: "3件" },
      ],
      caption: "予測した値はキャッシュには書き込まれません。",
    },
    fetchOrder: {
      twice: " を2回",
      todo: "todo を取得",
      labels: "labels を取得",
      parallel: "todo と labels を並列に取得",
      shown: "表示",
    },
    scopes: { namespace: "名前空間", definition: "定義", entry: "エントリ" },
  },
};

export const scopeTree = {
  namespace: "todoQueries",
  definitions: [
    { name: "todoQueries.list", entries: ['todoQueries.list("all")', 'todoQueries.list("done")'] },
    { name: "todoQueries.detail", entries: ["todoQueries.detail(1)", "todoQueries.detail(2)"] },
  ],
};

function toTimelineMarkdown(locale: Locale): string {
  const { press, screen, cache, before, predicted, outcomes, caption } =
    figureTexts[locale].timeline;

  const items = outcomes.map(({ name, end, after }) => {
    const cacheEnd = after === before ? "" : ` → (${end}) ${after}`;

    return `- ${name}
  - ${screen}: ${before} → (${press}) ${predicted} → (${end}) ${after}
  - ${cache}: ${before}${cacheEnd}`;
  });

  return `${items.join("\n")}\n\n${caption}`;
}

function toFetchOrderMarkdown(locale: Locale): string {
  const { twice, todo, labels, parallel, shown } = figureTexts[locale].fetchOrder;

  return `- \`useQuery\`${twice}: ${todo} → ${labels} → ${shown}
- \`useQueries\`: ${parallel} → ${shown}`;
}

function toScopeTreeMarkdown(locale: Locale): string {
  const { namespace, definition, entry } = figureTexts[locale].scopes;

  const definitions = scopeTree.definitions.map(({ name, entries }) => {
    const items = entries.map((item) => {
      return `\n    - \`${item}\` (${entry})`;
    });

    return `\n  - \`${name}\` (${definition})${items.join("")}`;
  });

  return `- \`${scopeTree.namespace}\` (${namespace})${definitions.join("")}`;
}

interface Figure {
  toMarkdown: (locale: Locale) => string;
  toSearchText?: (locale: Locale) => string;
}

export const figures = new Map<string, Figure>([
  [
    "OptimisticTimeline",
    {
      toMarkdown: toTimelineMarkdown,
      toSearchText: (locale) => {
        return figureTexts[locale].timeline.caption;
      },
    },
  ],
  ["FetchOrder", { toMarkdown: toFetchOrderMarkdown }],
  ["ScopeTree", { toMarkdown: toScopeTreeMarkdown }],
]);
