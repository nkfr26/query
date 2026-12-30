import defaultMdxComponents from "fumadocs-ui/mdx";
import type { ComponentProps } from "react";

const { table: ScrollableTable } = defaultMdxComponents;

export function Table({ className = "", ...props }: ComponentProps<"table">) {
  return (
    <div className="bg-fd-card *:fd-scroll-container *:focus-visible:ring-fd-ring @container my-6 overflow-hidden rounded-xl border *:my-0 *:focus-visible:ring-2 *:focus-visible:outline-hidden *:focus-visible:ring-inset">
      <ScrollableTable className={`rounded-none! border-0! ${className}`} {...props} />
    </div>
  );
}
