import { useI18n } from "fumadocs-ui/contexts/i18n";
import { Trash2 } from "lucide-react";

import { rejectedId } from "./items.ts";
import type { Item as ItemData } from "./items.ts";

const rowStyle = "flex h-10 items-center justify-between gap-2 text-sm";

const skeletonIds = [1, 2, 3];

export function Item({ item, onDelete }: { item: ItemData; onDelete: (id: number) => void }) {
  const { locale } = useI18n();
  const isJapanese = locale === "ja";

  return (
    <li className={rowStyle}>
      <span className="flex flex-wrap items-baseline gap-x-2 whitespace-nowrap">
        {item.name}
        {item.id === rejectedId ? (
          <span className="text-fd-muted-foreground text-xs">
            {isJapanese ? "サーバーが拒否" : "Server rejects"}
          </span>
        ) : null}
      </span>
      <button
        type="button"
        aria-label={isJapanese ? `${item.name} を削除` : `Delete ${item.name}`}
        title={isJapanese ? "削除" : "Delete"}
        className="text-fd-muted-foreground hover:bg-predicted-soft hover:text-predicted-text relative grid size-8 shrink-0 cursor-pointer place-items-center rounded-md transition-colors pointer-coarse:before:absolute pointer-coarse:before:-inset-1"
        onClick={() => {
          onDelete(item.id);
        }}
      >
        <Trash2 className="size-4.25" />
      </button>
    </li>
  );
}

export function Loading() {
  return skeletonIds.map((id) => {
    return (
      <li key={id} aria-hidden="true" className={rowStyle}>
        <span className="bg-fd-accent h-3 w-2/5 rounded-sm motion-safe:animate-pulse" />
      </li>
    );
  });
}
