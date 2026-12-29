import {
  startTransition,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useOptimistic,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";
import type { Dispatch, RefObject, SetStateAction, TransitionStartFunction } from "react";

import type { Prediction } from "../core/optimistic.ts";
import type { QueryClient, QueryClientInternals } from "../core/query-client.ts";
import { SETTLED_DATA, SETTLED_FAILED, isStaleByTime } from "../core/query.ts";
import type { Fetch, SettledData, Snapshot } from "../core/query.ts";
import { reportGlobalError } from "../core/report-global-error.ts";
import { ENTRY, INTERNAL } from "../core/types.ts";
import type { QueryBehavior, QueryEntry } from "../core/types.ts";
import { noop } from "../core/utils.ts";
import { useQueryClient } from "./query-provider.tsx";

export interface QueryResult<T> {
  readonly data: T;
  readonly confirmed: T;
}

export interface InfiniteQueryResult<T> extends QueryResult<T> {
  readonly fetchNextPage: () => Promise<void>;
  readonly hasNextPage: boolean;
}

type DataSnapshot = Snapshot<unknown> & { readonly settled_: SettledData<unknown> };

type Delivered = ReadonlyMap<string, Snapshot<unknown>>;

interface Rendered {
  readonly entry_: QueryEntry;
  readonly queryHash_: string;
  readonly snapshot_: DataSnapshot;
}

interface Layer extends Prediction {
  readonly queryHash_: string;
}

type Updater = Prediction["updaters_"][number];

interface Failure {
  readonly updater_: Updater;
  readonly error_: unknown;
}

const noLayers: readonly Layer[] = [];
const noPredictions: readonly Prediction[] = [];

export function noSubscription(): () => void {
  return noop;
}

function reducer(layers: readonly Layer[], layer: Layer): readonly Layer[] {
  const received = layers.some(({ queryHash_, call_ }) => {
    return queryHash_ === layer.queryHash_ && call_ === layer.call_;
  });

  return received ? layers : [...layers, layer];
}

const reportedUpdaters =
  /* @__PURE__ */
  new WeakSet<Updater>();

interface Predicted {
  readonly value_: unknown;
  readonly failures_: readonly Failure[];
}

function predict(
  predictions: readonly Prediction[],
  confirmed: unknown,
  input: unknown
): Predicted {
  let value = confirmed;
  const failures: Failure[] = [];

  for (const { updaters_ } of predictions) {
    for (const updater of updaters_) {
      try {
        value = updater(value, { input });
      } catch (error) {
        failures.push({ updater_: updater, error_: error });
      }
    }
  }

  return { value_: value, failures_: failures };
}

function predicted(
  { entry_, queryHash_, snapshot_ }: Rendered,
  layers: readonly Layer[],
  held: readonly Prediction[],
  generation: number
): Predicted {
  const { data_, dataUpdateCount_ = 0 } = snapshot_.settled_;

  // React can show newer data while the revert of a prediction still waits for a queued
  // useActionState call, so a prediction applies only to data from before its call ended.
  const received = layers.filter(({ queryHash_: key, call_ }) => {
    const { clears_, dataUpdateCountAtEnd_ = Infinity } = call_;

    return (
      key === queryHash_ && clears_ === generation && dataUpdateCount_ <= dataUpdateCountAtEnd_
    );
  });

  const arriving = held.filter(({ call_ }) => {
    return !received.some((layer) => {
      return layer.call_ === call_;
    });
  });

  return predict([...received, ...arriving], data_, entry_[ENTRY].input_);
}

function keyOf(entry: QueryEntry): string {
  return entry[ENTRY].queryHash_;
}

function behaviorOf(entry: QueryEntry): QueryBehavior | undefined {
  return entry[ENTRY].definition_.behavior_;
}

interface NextPage {
  readonly behavior_: QueryBehavior;
  readonly fetchNextPage_: () => Promise<void>;
}

type NextPages = ReadonlyMap<string, NextPage>;

const noNextPages: NextPages =
  /* @__PURE__ */
  new Map();

function nextPagesOf(
  client: QueryClient,
  entries: readonly QueryEntry[],
  previous: NextPages
): NextPages {
  let next: Map<string, NextPage> | undefined;

  for (const entry of entries) {
    const behavior = behaviorOf(entry);

    if (behavior !== undefined) {
      const key = keyOf(entry);
      next ??= new Map();
      next.set(
        key,
        previous.get(key) ?? {
          behavior_: behavior,
          fetchNextPage_: async () => {
            await behavior.fetchNextPage_(client, entry);
          },
        }
      );
    }
  }

  return next ?? noNextPages;
}

function hasData(snapshot: Snapshot<unknown>): snapshot is DataSnapshot {
  return snapshot.settled_.kind_ === SETTLED_DATA;
}

function dataOf(snapshot: Snapshot<unknown>): unknown {
  return hasData(snapshot) ? snapshot.settled_.data_ : undefined;
}

function sameData(a: Snapshot<unknown>, b: Snapshot<unknown>): boolean {
  return Object.is(dataOf(a), dataOf(b));
}

function fetchOptimistic(
  entry: QueryEntry,
  snapshot: Snapshot<unknown>,
  fetch: QueryClientInternals["fetch_"]
): Pick<Fetch, "promise_"> {
  const { settled_, fetch_ } = snapshot;

  if (settled_.kind_ === SETTLED_FAILED && fetch_ === undefined && !isStaleByTime(snapshot, 0)) {
    throw settled_.error_;
  }

  return fetch(entry);
}

function createResult(
  snapshot: DataSnapshot,
  data: unknown,
  nextPage: NextPage | undefined
): QueryResult<unknown> | InfiniteQueryResult<unknown> {
  const confirmed = snapshot.settled_.data_;

  return nextPage === undefined
    ? { data, confirmed }
    : {
        data,
        confirmed,
        fetchNextPage: nextPage.fetchNextPage_,
        hasNextPage: nextPage.behavior_.hasNextPage_(confirmed),
      };
}

function readAll(entries: readonly QueryEntry[], read: QueryClientInternals["read_"]): Delivered {
  return new Map(
    entries.map((entry) => {
      return [keyOf(entry), read(entry)];
    })
  );
}

function deliverSnapshot(
  setState: Dispatch<SetStateAction<Delivered>>,
  key: string,
  snapshot: Snapshot<unknown>,
  urgent: boolean
): void {
  // React drops a render whose state did not change, also when the render read another value from the
  // cache, so clear() changes the state of a component that has no item for the entry yet.
  const update = (delivered: Delivered): Delivered => {
    return new Map(delivered).set(key, snapshot);
  };

  if (urgent) {
    setState(update);
  } else {
    startTransition(() => {
      setState(update);
    });
  }
}

// React renders each transition lane on its own and reverts an optimistic update in the render of
// its lane, so two Actions that end together would show one of their updaters for a commit. The
// startTransition of useTransition queues an update on its own hook in each transition, and React
// renders together the lanes of the updates queued on one hook.
function receivePrediction(
  startPrediction: TransitionStartFunction,
  setOptimistic: (layer: Layer) => void,
  key: string,
  prediction: Prediction
): void {
  startPrediction(async () => {
    setOptimistic({ ...prediction, queryHash_: key });
    await prediction.call_.done_;
  });
}

function reportFailures(failures: readonly Failure[]): void {
  for (const { updater_, error_ } of failures) {
    if (!reportedUpdaters.has(updater_)) {
      reportedUpdaters.add(updater_);
      reportGlobalError(error_);
    }
  }
}

function isFulfilled(promise: PromiseLike<unknown> | undefined): promise is PromiseLike<unknown> {
  return promise !== undefined && "status" in promise && promise.status === "fulfilled";
}

function useRendered(
  entries: readonly QueryEntry[],
  state: Delivered,
  { read_, fetch_ }: QueryClientInternals,
  thenables: RefObject<readonly PromiseLike<unknown>[]>
): Rendered[] {
  const delivered = entries.map((entry) => {
    const item = state.get(keyOf(entry));
    const cached = read_(entry);

    const snapshot = item !== undefined && hasData(item) && hasData(cached) ? item : cached;

    if (!hasData(snapshot)) {
      fetchOptimistic(entry, snapshot, fetch_);
    }

    return hasData(snapshot) ? snapshot : undefined;
  });

  const rendered: Rendered[] = [];
  const previousState = thenables.current;
  const thenableState: PromiseLike<unknown>[] = [];
  thenables.current = thenableState;

  const trackUsedThenable = (next: PromiseLike<unknown>): PromiseLike<unknown> => {
    const previous = previousState[thenableState.length];
    const promise = isFulfilled(previous) ? previous : next;
    thenableState.push(promise);

    return promise;
  };

  for (const [index, entry] of entries.entries()) {
    const latest = read_(entry);
    let snapshot = hasData(latest) ? (delivered[index] ?? latest) : latest;

    // When React renders a suspended mount again, `use` is where it starts to create the hooks that
    // the suspended render did not reach, so each entry calls it, also with data. React renders a
    // suspended component again with the promises it saw before, position by position: when a
    // position gets another promise, React warns and uses the old one.
    while (!hasData(snapshot)) {
      use(trackUsedThenable(fetchOptimistic(entry, snapshot, fetch_).promise_));
      snapshot = read_(entry);
    }

    use(
      trackUsedThenable(
        snapshot.settled_.promise_ ??
          Object.assign(Promise.resolve(undefined), { status: "fulfilled" })
      )
    );

    rendered.push({ entry_: entry, queryHash_: keyOf(entry), snapshot_: snapshot });
  }

  return rendered;
}

function usePresent(entries: readonly QueryEntry[], read: QueryClientInternals["read_"]): void {
  const present = () => {
    return entries.every((entry) => {
      return hasData(read(entry));
    });
  };

  // useSyncExternalStore checks snapshots before committing a transition without subscribing.
  useSyncExternalStore(noSubscription, present, present);
}

function useNextPages(
  client: QueryClient,
  entries: readonly QueryEntry[],
  keyList: string
): NextPages {
  const create = (previous: NextPages) => {
    return { client_: client, keyList_: keyList, fetches_: nextPagesOf(client, entries, previous) };
  };

  const [nextPages, setNextPages] = useState(() => {
    return create(noNextPages);
  });

  if (nextPages.client_ !== client || nextPages.keyList_ !== keyList) {
    setNextPages(create(nextPages.client_ === client ? nextPages.fetches_ : noNextPages));
  }

  return nextPages.fetches_;
}

export function useBaseQuery(entries: readonly QueryEntry[]): QueryResult<unknown>[] {
  const client = useQueryClient();
  const internals = client[INTERNAL];
  const { read_, fetch_, clears_ } = internals;
  const [optimisticState, setOptimistic] = useOptimistic(noLayers, reducer);
  const [, startPrediction] = useTransition();

  const [state, setState] = useState(() => {
    return readAll(entries, read_);
  });

  const thenables = useRef<readonly PromiseLike<unknown>[]>([]);

  const rendered = useRendered(entries, state, client[INTERNAL], thenables);

  // React replays a suspended mount with the state its first attempt created, before the fetch
  // filled the cache, so an entry can show data that the state has no data for.
  const stale = rendered.some(({ queryHash_, snapshot_ }) => {
    const item = state.get(queryHash_);

    return item !== undefined && !hasData(item) && hasData(snapshot_);
  });

  if (stale) {
    setState(
      new Map(
        rendered.map(({ queryHash_, snapshot_ }) => {
          return [queryHash_, snapshot_];
        })
      )
    );
  }

  usePresent(entries, read_);

  const keyList = rendered
    .map(({ queryHash_ }) => {
      return queryHash_;
    })
    .join("\n");

  const nextPages = useNextPages(client, entries, keyList);

  const staleTimeAt = useEffectEvent((index: number, subscribed: QueryEntry) => {
    return (entries[index] ?? subscribed).staleTime ?? client[INTERNAL].staleTime_;
  });

  const isShown = useEffectEvent((key: string, { settled_ }: Snapshot<unknown>) => {
    return rendered.some(({ queryHash_, snapshot_ }) => {
      return queryHash_ === key && snapshot_.settled_ === settled_;
    });
  });

  const subscribe = useEffectEvent(({ observe_ }: QueryClientInternals, keys: string) => {
    const unobserves = rendered.map(({ entry_, queryHash_ }, index) => {
      let delivered = read_(entry_);

      return observe_(entry_, {
        onQueryUpdate_: (snapshot, urgent) => {
          const current = hasData(delivered)
            ? sameData(delivered, snapshot)
            : isShown(queryHash_, snapshot);

          // React keeps an update that does not change the state in the queue, and renders once more
          // when an urgent render skips it.
          if (!hasData(snapshot) || !current) {
            delivered = snapshot;
            deliverSnapshot(setState, queryHash_, snapshot, urgent);
          }
        },
        receive_: (prediction) => {
          // React keeps an optimistic update made while the component suspends, and commits it
          // when the component shows again, before the revert, even after the Action ended.
          const waiting = rendered.some((item) => {
            return !hasData(read_(item.entry_));
          });

          if (!waiting) {
            receivePrediction(startPrediction, setOptimistic, queryHash_, prediction);
          }
        },
        staleTime_: () => {
          return staleTimeAt(index, entry_);
        },
      });
    });

    const latest = rendered.map(({ entry_, snapshot_ }) => {
      return { entry_, rendered_: snapshot_, snapshot_: read_(entry_) };
    });

    const next = readAll(entries, read_);

    const switched =
      next.size !== state.size ||
      keys.split("\n").some((key) => {
        return !state.has(key);
      });

    const changed = latest.some(({ rendered_: shown, snapshot_ }) => {
      return !sameData(shown, snapshot_);
    });

    for (const [key, snapshot] of next) {
      if (!hasData(snapshot)) {
        deliverSnapshot(setState, key, snapshot, true);
      }
    }

    if (switched || changed) {
      startTransition(() => {
        setState(next);
      });
    }

    for (const [index, item] of latest.entries()) {
      if (isStaleByTime(item.snapshot_, staleTimeAt(index, item.entry_))) {
        fetch_(item.entry_);
      }
    }

    return () => {
      for (const unobserve of unobserves) {
        unobserve();
      }
    };
  });

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- subscribe() writes the cache changes made since the render to state, as useSyncExternalStore checks for changes when it subscribes
    return subscribe(client[INTERNAL], keyList);
  }, [client, keyList]);

  const receiveHeld = useEffectEvent(() => {
    const { optimistic_ } = internals.hooks_;

    if (optimistic_ === undefined) {
      return;
    }

    for (const { entry_, queryHash_ } of rendered) {
      for (const prediction of optimistic_.held_(entry_)) {
        receivePrediction(startPrediction, setOptimistic, queryHash_, prediction);
      }
    }
  });

  // React runs layout effects again when a Suspense boundary shows its content again.
  useLayoutEffect(() => {
    receiveHeld();
  }, []);

  const generation = clears_();
  const { optimistic_ } = internals.hooks_;

  const views = rendered.map((item) => {
    const prediction = predicted(
      item,
      optimisticState,
      optimistic_?.held_(item.entry_) ?? noPredictions,
      generation
    );

    return { ...item, prediction_: prediction };
  });

  const failures = views.flatMap(({ prediction_ }) => {
    return prediction_.failures_;
  });

  const results = views.map((item) => {
    return createResult(item.snapshot_, item.prediction_.value_, nextPages.get(item.queryHash_));
  });

  useLayoutEffect(() => {
    thenables.current = [];
    reportFailures(failures);
  });

  return results;
}
