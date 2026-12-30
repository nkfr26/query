import { confirmedStyle, fetchingStyle } from "../lib/cell-styles.ts";
import { useFigureTexts } from "../lib/use-figure-texts.ts";

export function FetchOrder() {
  const text = useFigureTexts().fetchOrder;

  return (
    <figure className="not-prose my-6 rounded-lg border p-3 text-xs whitespace-nowrap sm:p-4 sm:text-sm">
      <div className="grid grid-cols-3 items-center gap-x-1 gap-y-2 sm:grid-cols-[auto_1fr_1fr_1fr]">
        <span className="col-span-full pe-3 sm:col-span-1">
          <code>useQuery</code>
          {text.twice}
        </span>
        <span className={fetchingStyle}>{text.todo}</span>
        <span className={fetchingStyle}>{text.labels}</span>
        <span className={confirmedStyle}>{text.shown}</span>
        <code className="col-span-full mt-3 pe-3 sm:col-span-1 sm:row-span-2">useQueries</code>
        <span className={`sm:mt-3 ${fetchingStyle}`}>{text.todo}</span>
        <span
          className={`col-span-2 row-span-2 grid place-items-center self-stretch sm:mt-3 ${confirmedStyle}`}
        >
          {text.shown}
        </span>
        <span className={fetchingStyle}>{text.labels}</span>
      </div>
    </figure>
  );
}
