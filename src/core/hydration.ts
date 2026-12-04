import type { QueryClient } from "./client.ts";
import { share } from "./share.ts";
import { INTERNAL } from "./types.ts";

export interface DehydratedEntry {
  readonly key: string;
  readonly data: unknown;
  readonly updatedAt: number;
}

export function dehydrate(client: QueryClient): DehydratedEntry[] {
  return [...client[INTERNAL].records].flatMap(([key, { settled }]) => {
    return settled.kind === "data" && !("error" in settled) && settled.invalidated !== true
      ? [{ key, data: settled.data, updatedAt: settled.at }]
      : [];
  });
}

export function hydrate(client: QueryClient, entries: readonly DehydratedEntry[]): void {
  const { records, received, changed } = client[INTERNAL];

  for (const { key, data, updatedAt } of entries) {
    const record = records.get(key);
    const current = record?.settled ?? received.get(key);

    if (current?.kind !== "data" || current.at < updatedAt) {
      const previous = current?.kind === "data" ? current.data : undefined;
      const settled = { kind: "data", data: share(previous, data), at: updatedAt } as const;

      if (record === undefined) {
        received.set(key, settled);
      } else {
        record.settled = settled;
        changed(record);
      }
    }
  }
}
