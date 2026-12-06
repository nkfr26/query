import type { Updater } from "./query-client.ts";
import { ENTRY } from "./types.ts";
import type { QueryEntry, QueryScope } from "./types.ts";
import { matchQuery } from "./utils.ts";

export interface OptimisticWrite {
  readonly scope: QueryScope;
  readonly updater: Updater<unknown, unknown>;
}

export interface OptimisticLayer {
  readonly sets: readonly OptimisticWrite[];
  readonly clears: number;
  readonly done: Promise<undefined>;
  keys: "all" | ReadonlySet<string>;
}

export interface Prediction {
  readonly call: OptimisticLayer;
  readonly updaters: readonly Updater<unknown, unknown>[];
}

export function predictionFor(call: OptimisticLayer, entry: QueryEntry): Prediction | undefined {
  if (call.keys !== "all" && !call.keys.has(entry[ENTRY].key)) {
    return undefined;
  }

  const updaters = call.sets.flatMap(({ scope, updater }) => {
    return matchQuery(scope, entry) ? [updater] : [];
  });

  return updaters.length === 0 ? undefined : { call, updaters };
}
