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
import { isStaleByTime } from "../core/query.ts";
import type { Fetch, Settled, Snapshot } from "../core/query.ts";
import { reportGlobalError } from "../core/report-global-error.ts";
import { ENTRY, INTERNAL } from "../core/types.ts";
import type { QueryBehavior, QueryEntry } from "../core/types.ts";
import { useQueryClient } from "./query-provider.tsx";

export interface QueryResult<T> {
  readonly data: T;
  readonly confirmed: T;
}

export interface InfiniteQueryResult<T> extends QueryResult<T> {
  readonly fetchNextPage: () => Promise<void>;
  readonly hasNextPage: boolean;
}

type DataSnapshot = Snapshot<unknown> & {
  readonly settled: Extract<Settled<unknown>, { readonly kind: "data" }>;
};

interface Delivered {
  readonly key: string;
  readonly snapshot: Snapshot<unknown>;
}

interface Rendered {
  readonly entry: QueryEntry;
  readonly key: string;
  readonly snapshot: DataSnapshot;
}

interface Layer extends Prediction {
  readonly key: string;
}

type Updater = Prediction["updaters"][number];

interface Failure {
  readonly updater: Updater;
  readonly error: unknown;
}

const noLayers: readonly Layer[] = [];

function noop(): void {
  // useSyncExternalStore checks snapshots before committing a transition without subscribing.
}

export function noSubscription(): () => void {
  return noop;
}

function reducer(layers: readonly Layer[], layer: Layer): readonly Layer[] {
  const received = layers.some(({ key, call }) => {
    return key === layer.key && call === layer.call;
  });

  return received ? layers : [...layers, layer];
}

const reportedUpdaters =
  /* @__PURE__ */
  new WeakSet<Updater>();

interface Predicted {
  readonly value: unknown;
  readonly failures: readonly Failure[];
}

function predict(
  predictions: readonly Prediction[],
  confirmed: unknown,
  input: unknown
): Predicted {
  let value = confirmed;
  const failures: Failure[] = [];

  for (const { updaters } of predictions) {
    for (const updater of updaters) {
      try {
        value = updater(value, { input });
      } catch (error) {
        failures.push({ updater, error });
      }
    }
  }

  return { value, failures };
}

function predicted(
  { entry, key, snapshot }: Rendered,
  layers: readonly Layer[],
  held: readonly Prediction[],
  generation: number
): Predicted {
  const received = layers.filter((layer) => {
    return layer.key === key && layer.call.clears === generation;
  });

  const arriving = held.filter(({ call }) => {
    return !received.some((layer) => {
      return layer.call === call;
    });
  });

  return predict([...received, ...arriving], snapshot.settled.data, entry[ENTRY].input);
}

const fulfilled: Promise<void> =
  /* @__PURE__ */
  Object.assign(Promise.resolve(), { status: "fulfilled" });

function keyOf(entry: QueryEntry): string {
  return entry[ENTRY].key;
}

function behaviorOf(entry: QueryEntry): QueryBehavior | undefined {
  return entry[ENTRY].definition.behavior;
}

interface NextPage {
  readonly behavior: QueryBehavior;
  readonly fetchNextPage: () => Promise<void>;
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
  return new Map(
    entries.flatMap((entry) => {
      const behavior = behaviorOf(entry);
      const key = keyOf(entry);

      if (behavior === undefined) {
        return [];
      }

      const nextPage = previous.get(key) ?? {
        behavior,
        fetchNextPage: async () => {
          await behavior.fetchNextPage(client, entry);
        },
      };

      return [[key, nextPage] as const];
    })
  );
}

function hasData(snapshot: Snapshot<unknown>): snapshot is DataSnapshot {
  return snapshot.settled.kind === "data";
}

function identityOf(snapshot: Snapshot<unknown>): unknown {
  return hasData(snapshot) ? snapshot.settled.data : snapshot.settled;
}

function sameData(a: Snapshot<unknown>, b: Snapshot<unknown>): boolean {
  return Object.is(identityOf(a), identityOf(b));
}

function fetchOptimistic(
  entry: QueryEntry,
  snapshot: Snapshot<unknown>,
  fetch: QueryClientInternals["fetch"]
): Pick<Fetch, "promise"> {
  const { settled } = snapshot;

  if (snapshot.fetch !== null) {
    return { promise: snapshot.fetch };
  }

  if (settled.kind === "failed" && !isStaleByTime(snapshot, 0)) {
    throw settled.error;
  }

  return fetch(entry);
}

function createResult(
  snapshot: DataSnapshot,
  data: unknown,
  nextPage: NextPage | undefined
): QueryResult<unknown> | InfiniteQueryResult<unknown> {
  const confirmed = snapshot.settled.data;

  return nextPage === undefined
    ? { data, confirmed }
    : {
        data,
        confirmed,
        fetchNextPage: nextPage.fetchNextPage,
        hasNextPage: nextPage.behavior.hasNextPage(confirmed),
      };
}

function deliverSnapshot(
  setState: Dispatch<SetStateAction<readonly Delivered[]>>,
  key: string,
  snapshot: Snapshot<unknown>,
  urgent: boolean,
  visible: boolean
): void {
  const update = (items: readonly Delivered[]): readonly Delivered[] => {
    let changed = false;

    const updated = items.map((item) => {
      // React renders an update made while a Suspense boundary hides the component in a render of
      // its own after the component shows again.
      const readsCacheEitherWay = !visible && !hasData(item.snapshot) && !hasData(snapshot);

      if (item.key !== key || sameData(item.snapshot, snapshot) || readsCacheEitherWay) {
        return item;
      }

      changed = true;

      return { key, snapshot };
    });

    return changed ? updated : items;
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
    setOptimistic({ ...prediction, key });
    await prediction.call.done;
  });
}

function reportFailures(failures: readonly Failure[]): void {
  for (const { updater, error } of failures) {
    if (!reportedUpdaters.has(updater)) {
      reportedUpdaters.add(updater);
      reportGlobalError(error);
    }
  }
}

function isFulfilled(promise: Promise<void> | undefined): promise is Promise<void> {
  return promise !== undefined && "status" in promise && promise.status === "fulfilled";
}

// React renders a suspended component again with the promises it saw before, position by position:
// when a position gets another promise, React warns and uses the old one.
function trackUsedThenable(
  thenableState: Promise<void>[],
  position: number,
  next: Promise<void>
): PromiseLike<void> {
  const previous = thenableState[position];
  const promise = isFulfilled(previous) ? previous : next;
  thenableState[position] = promise;

  return promise;
}

function useRendered(
  entries: readonly QueryEntry[],
  state: readonly Delivered[],
  { read, fetch }: QueryClientInternals,
  thenableState: RefObject<Promise<void>[]>
): Rendered[] {
  const delivered = entries.map((entry, index) => {
    const item = state[index];
    const cached = read(entry);

    const snapshot =
      item?.key === keyOf(entry) && hasData(item.snapshot) && hasData(cached)
        ? item.snapshot
        : cached;

    if (!hasData(snapshot)) {
      fetchOptimistic(entry, snapshot, fetch);
    }

    return hasData(snapshot) ? snapshot : undefined;
  });

  const rendered: Rendered[] = [];
  let position = 0;

  for (const [index, entry] of entries.entries()) {
    // Starting the fetches above runs each fn up to its first await, which can write this entry.
    const cached = read(entry);
    let snapshot = hasData(cached) ? (delivered[index] ?? cached) : cached;

    // When React renders a suspended mount again, `use` is where it starts to create the hooks that
    // the suspended render did not reach, so each entry calls it, also with data.
    for (;;) {
      const next = hasData(snapshot) ? fulfilled : fetchOptimistic(entry, snapshot, fetch).promise;
      use(trackUsedThenable(thenableState.current, position, next));
      position += 1;

      if (hasData(snapshot)) {
        break;
      }

      snapshot = read(entry);
    }

    rendered.push({ entry, key: keyOf(entry), snapshot });
  }

  return rendered;
}

function usePresent(entries: readonly QueryEntry[], read: QueryClientInternals["read"]): void {
  const present = () => {
    return entries.every((entry) => {
      return hasData(read(entry));
    });
  };

  useSyncExternalStore(noSubscription, present, present);
}

function useNextPages(
  client: QueryClient,
  entries: readonly QueryEntry[],
  keyList: string
): NextPages {
  const [nextPages, setNextPages] = useState(() => {
    return { client, keyList, fetches: nextPagesOf(client, entries, noNextPages) };
  });

  if (nextPages.client !== client || nextPages.keyList !== keyList) {
    const previous = nextPages.client === client ? nextPages.fetches : noNextPages;
    setNextPages({ client, keyList, fetches: nextPagesOf(client, entries, previous) });
  }

  return nextPages.fetches;
}

export function useBaseQuery(entries: readonly QueryEntry[]): QueryResult<unknown>[] {
  const client = useQueryClient();
  const { read, fetch, held, clears } = client[INTERNAL];
  const [optimisticState, setOptimistic] = useOptimistic(noLayers, reducer);
  const [, startPrediction] = useTransition();

  const [state, setState] = useState<readonly Delivered[]>(() => {
    return entries.map((entry) => {
      return { key: keyOf(entry), snapshot: read(entry) };
    });
  });

  const thenableState = useRef<Promise<void>[]>([]);

  const rendered = useRendered(entries, state, client[INTERNAL], thenableState);
  usePresent(entries, read);
  const visible = useRef(false);

  const keyList = rendered
    .map(({ key }) => {
      return key;
    })
    .join("\n");

  const nextPages = useNextPages(client, entries, keyList);

  const staleTimeAt = useEffectEvent((index: number) => {
    return entries[index]?.staleTime ?? client[INTERNAL].staleTime;
  });

  const subscribe = useEffectEvent(({ observe }: QueryClientInternals, keys: string) => {
    const unobserves = rendered.map(({ entry, key }, index) => {
      return observe(entry, {
        deliver: (snapshot, urgent) => {
          deliverSnapshot(setState, key, snapshot, urgent, visible.current);
        },
        receive: (prediction) => {
          // React keeps an optimistic update made while the component suspends, and commits it
          // when the component shows again, before the revert, even after the Action ended.
          const waiting = rendered.some((item) => {
            return !hasData(read(item.entry));
          });

          if (!waiting) {
            receivePrediction(startPrediction, setOptimistic, key, prediction);
          }
        },
        staleTime: () => {
          return staleTimeAt(index);
        },
      });
    });

    const latest = rendered.map(({ entry, key, snapshot }) => {
      return { entry, key, rendered: snapshot, snapshot: read(entry) };
    });

    const cleared = new Map(
      latest.flatMap(({ key, snapshot }) => {
        return hasData(snapshot) ? [] : [[key, snapshot] as const];
      })
    );

    if (cleared.size > 0) {
      setState((previous) => {
        return previous.map((item) => {
          const empty = cleared.get(item.key);

          return empty === undefined ? item : { key: item.key, snapshot: empty };
        });
      });
    }

    const reordered =
      keys !==
      state
        .map(({ key }) => {
          return key;
        })
        .join("\n");

    const changed = latest.some(({ rendered: shown, snapshot }) => {
      return !sameData(shown, snapshot);
    });

    if (reordered || changed) {
      startTransition(() => {
        setState(
          latest.map(({ key, snapshot }) => {
            return { key, snapshot };
          })
        );
      });
    }

    for (const [index, item] of latest.entries()) {
      if (isStaleByTime(item.snapshot, staleTimeAt(index))) {
        fetch(item.entry);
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
    for (const { entry, key } of rendered) {
      for (const prediction of held(entry)) {
        receivePrediction(startPrediction, setOptimistic, key, prediction);
      }
    }
  });

  // React cleans up layout effects, but not passive ones, when a Suspense boundary hides its content,
  // and runs them again when it shows the content again.
  useLayoutEffect(() => {
    visible.current = true;
    receiveHeld();

    return () => {
      visible.current = false;
    };
  }, []);

  const generation = clears();

  const views = rendered.map((item) => {
    const prediction = predicted(item, optimisticState, held(item.entry), generation);

    return { ...item, prediction };
  });

  const failures = views.flatMap(({ prediction }) => {
    return prediction.failures;
  });

  const results = views.map((item) => {
    return createResult(item.snapshot, item.prediction.value, nextPages.get(item.key));
  });

  useLayoutEffect(() => {
    reportFailures(failures);
  });

  return results;
}
