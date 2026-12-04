import type { Updater } from "./client.ts";
import { covers } from "./scope.ts";
import { ENTRY } from "./types.ts";
import type { QueryEntry, QueryScope } from "./types.ts";

export interface OptimisticSet {
  readonly scope: QueryScope;
  readonly updater: Updater<unknown, unknown>;
}

export interface OptimisticCall {
  readonly sets: readonly OptimisticSet[];
  readonly clears: number;
  readonly done: Promise<undefined>;
  keys: "all" | ReadonlySet<string>;
}

export interface Prediction {
  readonly call: OptimisticCall;
  readonly updaters: readonly Updater<unknown, unknown>[];
}

export function predictionFor(call: OptimisticCall, entry: QueryEntry): Prediction | undefined {
  if (call.keys !== "all" && !call.keys.has(entry[ENTRY].key)) {
    return undefined;
  }

  const updaters = call.sets.flatMap(({ scope, updater }) => {
    return covers(scope, entry) ? [updater] : [];
  });

  return updaters.length === 0 ? undefined : { call, updaters };
}
