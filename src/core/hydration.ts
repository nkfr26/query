import { gcDelay } from "./query-client.ts";
import type { QueryClient } from "./query-client.ts";
import type { Received, SettledData } from "./query.ts";
import { INTERNAL } from "./types.ts";
import { freezeInDevelopment, replaceEqualDeep } from "./utils.ts";

export interface DehydratedQuery {
  readonly key: string;
  readonly data: unknown;
  readonly at: number;
}

export type DehydratedState = readonly DehydratedQuery[];

export function dehydrate(client: QueryClient): DehydratedQuery[] {
  return [...client[INTERNAL].queries].flatMap(([key, { settled }]) => {
    return settled.kind === "data" && !("error" in settled) && settled.invalidated !== true
      ? [{ key, data: settled.data, at: settled.at }]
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

export function hydrate(client: QueryClient, dehydratedState: DehydratedState): void {
  const { queries, received, changed, gcTime } = client[INTERNAL];
  const delay = gcDelay(gcTime);

  for (const { key, data, at } of dehydratedState) {
    const query = queries.get(key);
    const arrived = received.get(key);
    const current = query?.settled ?? arrived?.settled;

    if (current?.kind !== "data" || current.at < at) {
      const previous = current?.kind === "data" ? current.data : undefined;
      const next = freezeInDevelopment(replaceEqualDeep(previous, data));

      const settled = { kind: "data", data: next, at } as const;

      if (query === undefined) {
        holdUntilRead(received, key, settled, delay);
      } else {
        query.settled = settled;
        query.invalidated = false;
        changed(query, !Object.is(previous, next));
      }
    }
  }
}
