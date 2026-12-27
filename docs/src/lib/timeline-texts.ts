export const timelineTexts = {
  en: {
    press: "Click",
    end: "Refetch ends",
    screen: "Screen",
    cache: "Cache",
    before: "3 todos",
    predicted: "Predicted: 2 todos",
    after: "2 todos",
    caption: "The predicted value is not written to the cache.",
  },
  ja: {
    press: "押す",
    end: "再取得が終わる",
    screen: "画面",
    cache: "キャッシュ",
    before: "3件",
    predicted: "予測した値 2件",
    after: "2件",
    caption: "予測した値はキャッシュには書き込まれません。",
  },
};

export function toTimelineMarkdown(locale: keyof typeof timelineTexts): string {
  const text = timelineTexts[locale];

  return `- ${text.screen}: ${text.before} → (${text.press}) ${text.predicted} → (${text.end}) ${text.after}
- ${text.cache}: ${text.before} → (${text.end}) ${text.after}

${text.caption}`;
}
