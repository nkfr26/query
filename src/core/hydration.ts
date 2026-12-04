import { gcDelay } from "./client.ts";
import type { QueryClient } from "./client.ts";
import type { Received, SettledData } from "./record.ts";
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

function holdUntilRead(
  received: Map<string, Received>,
  key: string,
  settled: SettledData<unknown>,
  delay: number | undefined
) {
  clearTimeout(received.get(key)?.gc);

  const gc =
    delay === undefined
      ? undefined
      : setTimeout(() => {
          received.delete(key);
        }, delay);

  received.set(key, { settled, gc });
}

export function hydrate(client: QueryClient, entries: readonly DehydratedEntry[]): void {
  const { records, received, changed, gcTime } = client[INTERNAL];
  const delay = gcDelay(gcTime);

  for (const { key, data, updatedAt } of entries) {
    const record = records.get(key);
    const arrived = received.get(key);
    const current = record?.settled ?? arrived?.settled;

    if (current?.kind !== "data" || current.at < updatedAt) {
      const previous = current?.kind === "data" ? current.data : undefined;
      const settled = { kind: "data", data: share(previous, data), at: updatedAt } as const;

      if (record === undefined) {
        holdUntilRead(received, key, settled, delay);
      } else {
        record.settled = settled;
        changed(record);
      }
    }
  }
}
