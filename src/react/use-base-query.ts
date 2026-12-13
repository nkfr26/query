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
} from "react";
import type { Dispatch, SetStateAction } from "react";

import type { Prediction } from "../core/optimistic.ts";
import type { QueryClient, QueryClientInternals } from "../core/query-client.ts";
import { isStaleByTime } from "../core/query.ts";
import type { Fetch, Settled, Snapshot } from "../core/query.ts";
import { reportGlobalError } from "../core/report-global-error.ts";
import { ENTRY, INTERNAL } from "../core/types.ts";
import type { QueryBehavior, QueryEntry } from "../core/types.ts";
import { replaceEqualDeep } from "../core/utils.ts";
import { useQueryClient } from "./query-provider.tsx";

export interface QueryResult<D, C = D> {
  readonly data: D;
  readonly confirmed: C;
  readonly error: unknown;
  readonly isFetching: boolean;
}

export interface InfiniteQueryResult<D, C = D> extends QueryResult<D, C> {
  readonly fetchNextPage: () => Promise<void>;
  readonly hasNextPage: boolean;
}

type QueryObserverResult = QueryResult<unknown> & { readonly hasNextPage?: boolean };

type Property = keyof QueryObserverResult;

export type Select = (data: unknown) => unknown;

type DataSnapshot = Snapshot<unknown> & {
  readonly settled: Extract<Settled<unknown>, { readonly kind: "data" }>;
};

interface Delivered {
  readonly key: string;
  readonly snapshot: Snapshot<unknown>;
}

interface Selection {
  readonly data: unknown;
  readonly select: Select;
  readonly result: unknown;
}

interface Slot {
  readonly tracked: Set<Property>;
  selection: Selection | undefined;
  select: Select | undefined;
  delivered: Snapshot<unknown>;
}

interface Rendered {
  readonly entry: QueryEntry;
  readonly key: string;
  readonly snapshot: DataSnapshot;
}

interface Change {
  readonly entry: QueryEntry;
  readonly key: string;
  readonly snapshot: Snapshot<unknown>;
  readonly urgent: boolean;
  readonly moved: boolean;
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

function noSubscription(): () => void {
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
  Object.assign(Promise.resolve(), { status: "fulfilled", value: undefined });

function slotOf(slots: Map<string, Slot>, key: string, delivered: Snapshot<unknown>): Slot {
  const slot = slots.get(key) ?? {
    tracked: new Set(),
    selection: undefined,
    select: undefined,
    delivered,
  };

  slots.set(key, slot);

  return slot;
}

function keyOf(entry: QueryEntry): string {
  return entry[ENTRY].key;
}

function behaviorOf(entry: QueryEntry): QueryBehavior | undefined {
  return entry[ENTRY].definition.behavior;
}

type NextPages = ReadonlyMap<string, () => Promise<void>>;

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

      const fetchNextPage =
        previous.get(key) ??
        (async () => {
          await behavior.fetchNextPage(client, entry);
        });

      return [[key, fetchNextPage] as const];
    })
  );
}

function hasData(snapshot: Snapshot<unknown>): snapshot is DataSnapshot {
  return snapshot.settled.kind === "data";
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

function selectedFrom(previous: Selection | undefined, data: unknown, select: Select): Selection {
  return previous !== undefined && previous.data === data && previous.select === select
    ? previous
    : { data, select, result: replaceEqualDeep(previous?.result, select(data)) };
}

function createResult(
  { settled, fetch }: DataSnapshot,
  data: unknown,
  behavior: QueryBehavior | undefined
): QueryObserverResult {
  const view = { data, confirmed: settled.data, error: settled.error, isFetching: fetch !== null };

  return behavior === undefined
    ? view
    : { ...view, hasNextPage: behavior.hasNextPage(settled.data) };
}

function resultIn(
  slot: Slot,
  snapshot: DataSnapshot,
  select: Select | undefined,
  behavior: QueryBehavior | undefined
): QueryObserverResult {
  if (select === undefined) {
    return createResult(snapshot, snapshot.settled.data, behavior);
  }

  slot.selection = selectedFrom(slot.selection, snapshot.settled.data, select);

  return createResult(snapshot, slot.selection.result, behavior);
}

function shouldNotifyListeners(
  slot: Slot,
  properties: Iterable<Property>,
  previous: Snapshot<unknown>,
  next: Snapshot<unknown>,
  select: Select | undefined,
  behavior: QueryBehavior | undefined
): boolean {
  if (!hasData(previous) || !hasData(next)) {
    return previous !== next;
  }

  try {
    const before = resultIn(slot, previous, select, behavior);
    const after = resultIn(slot, next, select, behavior);

    return [...properties].some((property) => {
      return !Object.is(before[property], after[property]);
    });
  } catch {
    return true;
  }
}

function withFetchOf(snapshot: Snapshot<unknown>) {
  return (previous: Snapshot<unknown>): Snapshot<unknown> => {
    return hasData(snapshot) ? { ...previous, fetch: snapshot.fetch } : snapshot;
  };
}

function changeOf(
  slot: Slot,
  entry: QueryEntry,
  properties: Iterable<Property>,
  shown: Snapshot<unknown>,
  latest: Snapshot<unknown>,
  select: Select | undefined
): Change {
  const behavior = behaviorOf(entry);
  const fetched = withFetchOf(latest)(shown);

  const urgent =
    (latest.fetch !== null || !hasData(latest)) &&
    shouldNotifyListeners(slot, properties, shown, fetched, select, behavior);

  slot.delivered = latest;

  return {
    entry,
    key: keyOf(entry),
    snapshot: latest,
    urgent,
    moved: shouldNotifyListeners(
      slot,
      properties,
      urgent && hasData(latest) ? fetched : shown,
      latest,
      select,
      behavior
    ),
  };
}

function setUrgent(
  setState: Dispatch<SetStateAction<readonly Delivered[]>>,
  changes: readonly Change[]
): void {
  const started = new Map(
    changes.flatMap(({ key, snapshot, urgent }) => {
      return urgent ? [[key, snapshot] as const] : [];
    })
  );

  if (started.size > 0) {
    setState((previous) => {
      return previous.map((item) => {
        const current = started.get(item.key);

        return current === undefined
          ? item
          : { key: item.key, snapshot: withFetchOf(current)(item.snapshot) };
      });
    });
  }
}

function setMoved(
  setState: Dispatch<SetStateAction<readonly Delivered[]>>,
  changes: readonly Change[]
): void {
  const moved = new Map(
    changes.flatMap(({ key, snapshot, moved: changed }) => {
      return changed ? [[key, snapshot] as const] : [];
    })
  );

  if (moved.size > 0) {
    startTransition(() => {
      setState((previous) => {
        return previous.map((item) => {
          const current = moved.get(item.key);

          return current === undefined ? item : { key: item.key, snapshot: current };
        });
      });
    });
  }
}

function publishTracked(
  slots: Map<string, Slot>,
  items: readonly (Rendered & { readonly read: ReadonlySet<Property> })[],
  select: Select | undefined
): Change[] {
  return items.flatMap(({ entry, key, snapshot, read }) => {
    const slot = slotOf(slots, key, snapshot);
    const selectChanged = slot.select !== select;
    slot.select = select;

    const fresh = [...read].filter((property) => {
      return !slot.tracked.has(property);
    });

    for (const property of read) {
      slot.tracked.add(property);
    }

    return fresh.length > 0 || selectChanged
      ? [changeOf(slot, entry, slot.tracked, snapshot, slot.delivered, select)]
      : [];
  });
}

function pruneSlots(slots: Map<string, Slot>, rendered: readonly Rendered[]): void {
  for (const key of slots.keys()) {
    if (
      !rendered.some((item) => {
        return item.key === key;
      })
    ) {
      slots.delete(key);
    }
  }
}

function reportFailures(failures: readonly Failure[]): void {
  for (const { updater, error } of failures) {
    if (!reportedUpdaters.has(updater)) {
      reportedUpdaters.add(updater);
      reportGlobalError(error);
    }
  }
}

function selectedIn(
  selectCache: (Selection | undefined)[],
  index: number,
  data: unknown,
  select: Select | undefined
): unknown {
  if (select === undefined) {
    return data;
  }

  const selection = selectedFrom(selectCache[index], data, select);
  selectCache[index] = selection;

  return selection.result;
}

function trackResult(
  read: Set<Property>,
  result: QueryObserverResult,
  fetchNextPage: (() => Promise<void>) | undefined
): QueryResult<unknown> {
  const track = (property: Property) => {
    read.add(property);
  };

  const tracking = {
    get data() {
      track("data");

      return result.data;
    },
    get confirmed() {
      track("confirmed");

      return result.confirmed;
    },
    get error() {
      track("error");

      return result.error;
    },
    get isFetching() {
      track("isFetching");

      return result.isFetching;
    },
  };

  return fetchNextPage === undefined
    ? tracking
    : Object.defineProperties(tracking, {
        fetchNextPage: { value: fetchNextPage, enumerable: true },
        hasNextPage: {
          get: () => {
            track("hasNextPage");

            return result.hasNextPage;
          },
          enumerable: true,
        },
      });
}

function useRendered(
  entries: readonly QueryEntry[],
  state: readonly Delivered[],
  { read, fetch }: QueryClientInternals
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

  for (const [index, entry] of entries.entries()) {
    // Starting the fetches above runs each fn up to its first await, which can write this entry.
    const cached = read(entry);
    let snapshot = hasData(cached) ? (delivered[index] ?? cached) : cached;

    // When React renders a suspended mount again, `use` is where it starts to create the hooks that
    // the suspended render did not reach, so each entry calls it, also with data. React gives `use`
    // the promises it saw before, so it can return for a fetch whose data the cache lost since.
    use(hasData(snapshot) ? fulfilled : fetchOptimistic(entry, snapshot, fetch).promise);

    while (!hasData(snapshot)) {
      snapshot = read(entry);
      use(hasData(snapshot) ? fulfilled : fetchOptimistic(entry, snapshot, fetch).promise);
    }

    rendered.push({ entry, key: keyOf(entry), snapshot });
  }

  return rendered;
}

function usePresent(entries: readonly QueryEntry[], read: QueryClientInternals["read"]): void {
  // Re-check before React commits a transition so a sibling whose entry lost data while another
  // sibling suspended re-renders and waits instead of committing deleted data and flashing fallback.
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

export function useBaseQuery(
  entries: readonly QueryEntry[],
  select: Select | undefined
): QueryResult<unknown>[] {
  const client = useQueryClient();
  const { read, fetch, held, clears } = client[INTERNAL];
  const [optimisticState, setOptimistic] = useOptimistic(noLayers, reducer);

  const [state, setState] = useState<readonly Delivered[]>(() => {
    return entries.map((entry) => {
      return { key: keyOf(entry), snapshot: read(entry) };
    });
  });

  const slots = useRef(new Map<string, Slot>());

  // oxlint-disable-next-line react/hook-use-state -- the array is one mutable object per component that is never replaced
  const [selectCache] = useState((): (Selection | undefined)[] => {
    return [];
  });

  const rendered = useRendered(entries, state, client[INTERNAL]);
  usePresent(entries, read);

  const keyList = rendered
    .map(({ key }) => {
      return key;
    })
    .join("\n");

  const nextPages = useNextPages(client, entries, keyList);

  const updateResult = useEffectEvent(
    (
      slot: Slot,
      entry: QueryEntry,
      apply: (previous: Snapshot<unknown>) => Snapshot<unknown>,
      urgent: boolean
    ) => {
      const previous = slot.delivered;
      const next = apply(previous);
      slot.delivered = next;

      if (!shouldNotifyListeners(slot, slot.tracked, previous, next, select, behaviorOf(entry))) {
        return;
      }

      const key = keyOf(entry);

      // An Action holds transition updates, so the state an urgent update renders can already show
      // what slot.delivered did not.
      const update = (items: readonly Delivered[]) => {
        const updated = items.map((item) => {
          if (item.key !== key) {
            return item;
          }

          const snapshot = apply(item.snapshot);

          return shouldNotifyListeners(
            slot,
            slot.tracked,
            item.snapshot,
            snapshot,
            select,
            behaviorOf(entry)
          )
            ? { key, snapshot }
            : item;
        });

        return updated.some((item, index) => {
          return item !== items[index];
        })
          ? updated
          : items;
      };

      if (urgent) {
        setState(update);
      } else {
        startTransition(() => {
          setState(update);
        });
      }
    }
  );

  const staleTimeAt = useEffectEvent((index: number) => {
    return entries[index]?.staleTime ?? client[INTERNAL].staleTime;
  });

  const subscribe = useEffectEvent(({ observe }: QueryClientInternals, keys: string) => {
    const observed = rendered.map((item) => {
      return { ...item, slot: slotOf(slots.current, item.key, item.snapshot) };
    });

    pruneSlots(slots.current, rendered);

    const unobserves = observed.map(({ entry, key, slot }, index) => {
      return observe(entry, {
        deliver: (snapshot, urgent) => {
          if (urgent) {
            updateResult(slot, entry, withFetchOf(snapshot), true);
          }

          updateResult(
            slot,
            entry,
            () => {
              return snapshot;
            },
            false
          );
        },
        receive: (prediction) => {
          startTransition(async () => {
            setOptimistic({ ...prediction, key });
            await prediction.call.done;
          });
        },
        staleTime: () => {
          return staleTimeAt(index);
        },
      });
    });

    const changes = observed.map(({ entry, slot, snapshot }) => {
      return changeOf(slot, entry, slot.tracked, snapshot, read(entry), select);
    });

    setUrgent(setState, changes);

    const reordered =
      keys !==
      state
        .map(({ key }) => {
          return key;
        })
        .join("\n");

    if (
      reordered ||
      changes.some(({ moved }) => {
        return moved;
      })
    ) {
      startTransition(() => {
        setState(
          changes.map(({ key, snapshot }) => {
            return { key, snapshot };
          })
        );
      });
    }

    for (const [index, change] of changes.entries()) {
      if (isStaleByTime(change.snapshot, staleTimeAt(index))) {
        fetch(change.entry);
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

  const publish = useEffectEvent(
    (items: readonly (Rendered & { readonly read: ReadonlySet<Property> })[]) => {
      const changes = publishTracked(slots.current, items, select);
      setUrgent(setState, changes);
      setMoved(setState, changes);
    }
  );

  const generation = clears();

  const views = rendered.map((item) => {
    const prediction = predicted(item, optimisticState, held(item.entry), generation);

    return { ...item, read: new Set<Property>(), prediction };
  });

  const failures = views.flatMap(({ prediction }) => {
    return prediction.failures;
  });

  const results = views.map((item, index) => {
    const shown = selectedIn(selectCache, index, item.prediction.value, select);

    return trackResult(
      item.read,
      createResult(item.snapshot, shown, behaviorOf(item.entry)),
      nextPages.get(item.key)
    );
  });

  useLayoutEffect(() => {
    publish(views);
  });

  useEffect(() => {
    reportFailures(failures);
  });

  return results;
}
