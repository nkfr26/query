import { useI18n } from "fumadocs-ui/contexts/i18n";

import { timelineTexts } from "../lib/timeline-texts.ts";

const cellStyle = "rounded-sm border px-2 py-1.5 text-center font-semibold";
const confirmedStyle = `${cellStyle} border-confirmed bg-confirmed-soft text-confirmed-text`;
const predictedStyle = `${cellStyle} border-dashed border-predicted bg-predicted-soft text-predicted-text`;

export function OptimisticTimeline() {
  const { locale } = useI18n();
  const text = locale === "ja" ? timelineTexts.ja : timelineTexts.en;

  return (
    <figure className="not-prose my-6 rounded-lg border p-4 text-xs sm:text-sm">
      <div className="grid grid-cols-[auto_1fr_2fr_1fr] items-center gap-x-1 gap-y-2">
        <span className="text-fd-muted-foreground col-start-3">{text.press}</span>
        <span className="text-fd-muted-foreground">{text.end}</span>
        <span className="pe-3 font-semibold">{text.screen}</span>
        <span className={confirmedStyle}>{text.before}</span>
        <span className={predictedStyle}>{text.predicted}</span>
        <span className={confirmedStyle}>{text.after}</span>
        <span className="pe-3 font-semibold">{text.cache}</span>
        <span className={`col-span-2 ${confirmedStyle}`}>{text.before}</span>
        <span className={confirmedStyle}>{text.after}</span>
      </div>
      <figcaption className="text-fd-muted-foreground mt-3">{text.caption}</figcaption>
    </figure>
  );
}
