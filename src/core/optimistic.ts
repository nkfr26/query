import type { QueryClient, Updater } from "./query-client.ts";
import type { Query } from "./query.ts";
import { ENTRY, INTERNAL } from "./types.ts";
import type { QueryEntry, QueryScope } from "./types.ts";
import { matchQuery } from "./utils.ts";

export interface OptimisticWrite {
  readonly scope_: QueryScope;
  readonly updater_: Updater<unknown, unknown>;
}

export interface OptimisticLayer {
  readonly sets_: readonly OptimisticWrite[];
  readonly clears_: number;
  readonly done_: Promise<undefined>;
  keys_?: Set<string>;
  dataUpdateCountAtEnd_?: number;
}

export interface Prediction {
  readonly call_: OptimisticLayer;
  readonly updaters_: readonly Updater<unknown, unknown>[];
}

export interface OptimisticHook {
  readonly layers_: Set<OptimisticLayer>;
  readonly held_: (entry: QueryEntry) => Prediction[];
  readonly release_: (entry: QueryEntry) => void;
  readonly clear_: () => void;
}

function predictionFor(call: OptimisticLayer, entry: QueryEntry): Prediction | undefined {
  if (call.keys_ !== undefined && !call.keys_.has(entry[ENTRY].queryHash_)) {
    return undefined;
  }

  const updaters = call.sets_.flatMap(({ scope_, updater_ }) => {
    return matchQuery(scope_, entry) ? [updater_] : [];
  });

  return updaters.length === 0 ? undefined : { call_: call, updaters_: updaters };
}

function createOptimisticHook(): OptimisticHook {
  const layers = new Set<OptimisticLayer>();

  return {
    layers_: layers,
    held_: (entry) => {
      const predictions: Prediction[] = [];

      for (const call of layers) {
        const prediction = predictionFor(call, entry);

        if (prediction !== undefined) {
          predictions.push(prediction);
        }
      }

      return predictions;
    },
    release_: (entry) => {
      for (const { keys_ } of layers) {
        keys_?.delete(entry[ENTRY].queryHash_);
      }
    },
    clear_: () => {
      layers.clear();
    },
  };
}

export function hold(client: QueryClient, call: OptimisticLayer): () => void {
  const { queries_, hooks_, dataUpdateCount_ } = client[INTERNAL];
  hooks_.optimistic_ ??= createOptimisticHook();
  const { layers_ } = hooks_.optimistic_;
  layers_.add(call);
  const reached = new Map<Query<unknown, unknown>, Prediction>();

  for (const { scope_, updater_ } of call.sets_) {
    for (const query of queries_.values()) {
      if (matchQuery(scope_, query.entry_)) {
        const updaters = reached.get(query)?.updaters_ ?? [];
        reached.set(query, { call_: call, updaters_: [...updaters, updater_] });
      }
    }
  }

  for (const [{ observers_ }, prediction] of reached) {
    for (const observer of observers_) {
      observer.receive_(prediction);
    }
  }

  return () => {
    call.dataUpdateCountAtEnd_ = dataUpdateCount_();
    layers_.delete(call);
  };
}
