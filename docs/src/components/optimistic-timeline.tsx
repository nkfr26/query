import { confirmedStyle, predictedStyle } from "../lib/cell-styles.ts";
import { useFigureTexts } from "../lib/use-figure-texts.ts";

const timeStyle =
  "text-fd-muted-foreground border-fd-muted-foreground/60 -mb-2 border-s border-dashed ps-1 pe-2 pb-2";

export function OptimisticTimeline() {
  const text = useFigureTexts().timeline;

  return (
    <figure className="not-prose my-6 rounded-lg border px-2 py-3 text-xs whitespace-nowrap sm:p-4 sm:text-sm">
      <div className="scroll-fade @container overflow-x-auto">
        <div className="grid min-w-max grid-cols-[auto_auto_1fr_1fr_auto] gap-x-0.5 gap-y-6 @2xl:grid-cols-[auto_2fr_3fr_3fr_2fr] @2xl:gap-x-1">
          {text.outcomes.map(({ name, end, after }) => {
            const isRefetched = after !== text.before;
            const predictedSpan = isRefetched ? "col-span-2" : "";
            const afterSpan = isRefetched ? "" : "col-span-2";

            return (
              <div key={name} className="col-span-full grid grid-cols-subgrid items-center gap-y-2">
                <span className="col-span-2 font-semibold">{name}</span>
                <span className={`${predictedSpan} ${timeStyle}`}>{text.press}</span>
                <span className={`${afterSpan} ${timeStyle}`}>{end}</span>
                <span className="pe-1 @2xl:pe-3">{text.screen}</span>
                <span className={confirmedStyle}>{text.before}</span>
                <span className={`${predictedSpan} ${predictedStyle}`}>{text.predicted}</span>
                <span className={`${afterSpan} ${confirmedStyle}`}>{after}</span>
                <span className="pe-1 @2xl:pe-3">{text.cache}</span>
                <span className={`${isRefetched ? "col-span-3" : "col-span-4"} ${confirmedStyle}`}>
                  {text.before}
                </span>
                {isRefetched ? <span className={confirmedStyle}>{after}</span> : null}
              </div>
            );
          })}
        </div>
      </div>
      <figcaption className="text-fd-muted-foreground mt-3 whitespace-normal">
        {text.caption}
      </figcaption>
    </figure>
  );
}
