/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- the hooks hold data of any entry; useQuery and useQueries give it the entry's type */
import { startTransition, use, useEffect, useEffectEvent, useOptimistic, useState } from "react";

import type { QueryClient, QueryClientInternals } from "../core/client.ts";
import type { Prediction } from "../core/optimistic.ts";
import { isStale } from "../core/record.ts";
import type { Fetch, Settled, Snapshot } from "../core/record.ts";
import { report } from "../core/report.ts";
import { share } from "../core/share.ts";
import { ENTRY, INTERNAL } from "../core/types.ts";
import type { InfiniteQueryEntry, QueryBehavior, QueryEntry } from "../core/types.ts";
import { useQueryClient } from "./provider.tsx";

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

type View = QueryResult<unknown> & { readonly hasNextPage?: boolean };

export type Select = (data: unknown) => unknown;

type DataSnapshot = Snapshot<unknown> & {
  readonly settled: Extract<Settled<unknown>, { readonly kind: "data" }>;
};

interface Delivered {
  readonly key: string;
  readonly snapshot: Snapshot<unknown>;
}

interface Slot {
  readonly tracked: Set<keyof View>;
  selection:
    | { readonly data: unknown; readonly select: Select; readonly result: unknown }
    | undefined;
  delivered: Snapshot<unknown> | undefined;
  nextPage:
    | { readonly key: string; readonly client: QueryClient; readonly fetch: () => Promise<void> }
    | undefined;
}

interface Rendered {
  readonly entry: QueryEntry;
  readonly key: string;
  readonly slot: Slot;
  readonly snapshot: DataSnapshot;
}

interface Layer extends Prediction {
  readonly key: string;
}

const noLayers: readonly Layer[] = [];

function addLayer(layers: readonly Layer[], layer: Layer): readonly Layer[] {
  const received = layers.some(({ key, call }) => {
    return key === layer.key && call === layer.call;
  });

  return received ? layers : [...layers, layer];
}

const reportedUpdaters =
  /* @__PURE__ */
  new WeakSet<Prediction["updaters"][number]>();

function predict(predictions: readonly Prediction[], confirmed: unknown, input: unknown): unknown {
  let value = confirmed;

  for (const { updaters } of predictions) {
    for (const updater of updaters) {
      try {
        value = updater(value, { input });
      } catch (error) {
        if (!reportedUpdaters.has(updater)) {
          reportedUpdaters.add(updater);
          report(error);
        }
      }
    }
  }

  return value;
}

function predicted(
  { entry, key, snapshot }: Rendered,
  layers: readonly Layer[],
  held: readonly Prediction[],
  generation: number
): unknown {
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

function slotAt(slots: Slot[], index: number): Slot {
  return (slots[index] ??= {
    tracked: new Set(),
    selection: undefined,
    delivered: undefined,
    nextPage: undefined,
  });
}

function keyOf(entry: QueryEntry): string {
  return entry[ENTRY].key;
}

function behaviorOf(entry: QueryEntry): QueryBehavior | undefined {
  return entry[ENTRY].definition.behavior;
}

function nextPageOf(
  slot: Slot,
  client: QueryClient,
  entry: QueryEntry,
  behavior: QueryBehavior
): () => Promise<void> {
  const key = keyOf(entry);

  if (slot.nextPage?.key !== key || slot.nextPage.client !== client) {
    slot.nextPage = {
      key,
      client,
      fetch: async () => {
        await behavior.fetchNextPage(client, entry);
      },
    };
  }

  return slot.nextPage.fetch;
}

function hasData(snapshot: Snapshot<unknown>): snapshot is DataSnapshot {
  return snapshot.settled.kind === "data";
}

function fetchFor(
  entry: QueryEntry,
  snapshot: Snapshot<unknown>,
  fetch: QueryClientInternals["fetch"]
): Pick<Fetch, "promise"> {
  const { settled } = snapshot;

  if (snapshot.fetch !== null) {
    return { promise: snapshot.fetch };
  }

  if (settled.kind === "failed" && !isStale(snapshot, 0)) {
    throw settled.error;
  }

  return fetch(entry);
}

function selected(slot: Slot, data: unknown, select: Select | undefined): unknown {
  if (select === undefined) {
    return data;
  }

  const { selection } = slot;

  if (selection !== undefined && selection.data === data && selection.select === select) {
    return selection.result;
  }

  const result = share(selection?.result, select(data));
  slot.selection = { data, select, result };

  return result;
}

function viewOf(
  slot: Slot,
  { settled, fetch }: DataSnapshot,
  select: Select | undefined,
  behavior: QueryBehavior | undefined,
  data: unknown = settled.data
): View {
  const view = {
    data: selected(slot, data, select),
    confirmed: settled.data,
    error: settled.error,
    isFetching: fetch !== null,
  };

  return behavior === undefined
    ? view
    : { ...view, hasNextPage: behavior.hasNextPage(settled.data) };
}

function changed(
  slot: Slot,
  previous: Snapshot<unknown> | undefined,
  next: Snapshot<unknown>,
  select: Select | undefined,
  behavior: QueryBehavior | undefined
): boolean {
  if (previous === undefined || !hasData(previous) || !hasData(next)) {
    return previous !== next;
  }

  const before = viewOf(slot, previous, select, behavior);
  const after = viewOf(slot, next, select, behavior);

  return [...slot.tracked].some((property) => {
    return !Object.is(before[property], after[property]);
  });
}

function advance(
  slot: Slot,
  entry: QueryEntry,
  previous: Snapshot<unknown> | undefined,
  next: Snapshot<unknown>,
  select: Select | undefined
): boolean {
  slot.delivered = next;

  return changed(slot, previous, next, select, behaviorOf(entry));
}

function withFetchOf(snapshot: Snapshot<unknown>) {
  return (previous: Snapshot<unknown> | undefined): Snapshot<unknown> => {
    return previous !== undefined && hasData(previous) && hasData(snapshot)
      ? { ...previous, fetch: snapshot.fetch }
      : snapshot;
  };
}

function track(
  slot: Slot,
  result: View,
  fetchNextPage: (() => Promise<void>) | undefined
): QueryResult<unknown> {
  const { tracked } = slot;

  const tracking = {
    get data() {
      tracked.add("data");

      return result.data;
    },
    get confirmed() {
      tracked.add("confirmed");

      return result.confirmed;
    },
    get error() {
      tracked.add("error");

      return result.error;
    },
    get isFetching() {
      tracked.add("isFetching");

      return result.isFetching;
    },
  };

  return fetchNextPage === undefined
    ? tracking
    : Object.defineProperties(tracking, {
        fetchNextPage: { value: fetchNextPage, enumerable: true },
        hasNextPage: {
          get: () => {
            tracked.add("hasNextPage");

            return result.hasNextPage;
          },
          enumerable: true,
        },
      });
}

function useRendered(
  entries: readonly QueryEntry[],
  state: readonly Delivered[],
  slots: Slot[],
  { read, fetch }: QueryClientInternals
): Rendered[] {
  const pending = entries.map((entry, index) => {
    const key = keyOf(entry);
    const delivered = state[index];

    const snapshot =
      delivered?.key === key && hasData(delivered.snapshot) ? delivered.snapshot : read(entry);

    if (!hasData(snapshot)) {
      fetchFor(entry, snapshot, fetch);
    }

    return { entry, key, slot: slotAt(slots, index), snapshot };
  });

  const rendered: Rendered[] = [];

  for (const item of pending) {
    let { snapshot } = item;
    use(hasData(snapshot) ? fulfilled : fetchFor(item.entry, snapshot, fetch).promise);

    while (!hasData(snapshot)) {
      snapshot = read(item.entry);

      if (!hasData(snapshot)) {
        use(fetchFor(item.entry, snapshot, fetch).promise);
      }
    }

    rendered.push({ ...item, snapshot });
  }

  return rendered;
}

export function useResults(
  entries: readonly QueryEntry[],
  select: Select | undefined
): QueryResult<unknown>[] {
  const client = useQueryClient();
  const { read, fetch, held, clears } = client[INTERNAL];
  const [layers, addOptimistic] = useOptimistic(noLayers, addLayer);

  const [state, setState] = useState<readonly Delivered[]>(() => {
    return entries.map((entry) => {
      return { key: keyOf(entry), snapshot: read(entry) };
    });
  });

  // oxlint-disable-next-line react/hook-use-state -- the slots are one mutable object per component that is never replaced
  const [slots] = useState<Slot[]>(() => {
    return [];
  });

  const rendered = useRendered(entries, state, slots, client[INTERNAL]);

  const deliver = useEffectEvent(
    (
      slot: Slot,
      entry: QueryEntry,
      apply: (previous: Snapshot<unknown> | undefined) => Snapshot<unknown>,
      urgent: boolean
    ) => {
      if (!advance(slot, entry, slot.delivered, apply(slot.delivered), select)) {
        return;
      }

      const key = keyOf(entry);

      const update = (previous: readonly Delivered[]) => {
        return previous.map((item) => {
          return item.key === key ? { key, snapshot: apply(item.snapshot) } : item;
        });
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

  const subscribe = useEffectEvent(({ observe }: QueryClientInternals) => {
    const unobserves = rendered.map(({ entry, key, slot }, index) => {
      return observe(entry, {
        deliver: (snapshot, urgent) => {
          if (urgent) {
            deliver(slot, entry, withFetchOf(snapshot), true);
          }

          deliver(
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
            addOptimistic({ ...prediction, key });
            await prediction.call.done;
          });
        },
        staleTime: () => {
          return staleTimeAt(index);
        },
      });
    });

    const latest = rendered.map(({ entry, key, slot, snapshot }) => {
      const current = read(entry);

      return {
        entry,
        key,
        snapshot: current,
        moved: advance(slot, entry, snapshot, current, select),
      };
    });

    const reordered =
      state.length !== latest.length ||
      state.some(({ key }, index) => {
        return key !== latest[index]?.key;
      });

    if (
      reordered ||
      latest.some(({ moved }) => {
        return moved;
      })
    ) {
      startTransition(() => {
        setState(
          latest.map(({ key, snapshot }) => {
            return { key, snapshot };
          })
        );
      });
    }

    for (const [index, { entry, snapshot }] of latest.entries()) {
      if (isStale(snapshot, staleTimeAt(index))) {
        fetch(entry);
      }
    }

    return () => {
      for (const unobserve of unobserves) {
        unobserve();
      }
    };
  });

  const keyList = rendered
    .map(({ key }) => {
      return key;
    })
    .join("\n");

  useEffect(() => {
    return subscribe(client[INTERNAL]);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the entries are new objects on every render, so their keys decide when to observe again
  }, [client, keyList]);

  const generation = clears();

  return rendered.map((item) => {
    const { entry, slot, snapshot } = item;
    const behavior = behaviorOf(entry);
    const data = predicted(item, layers, held(entry), generation);

    return track(
      slot,
      viewOf(slot, snapshot, select, behavior, data),
      behavior === undefined ? undefined : nextPageOf(slot, client, entry, behavior)
    );
  });
}

type ResultOf<E> =
  E extends InfiniteQueryEntry<infer T>
    ? InfiniteQueryResult<T>
    : E extends QueryEntry<infer T>
      ? QueryResult<T>
      : never;

type OnlyEntryProperties<E> = {
  readonly [P in keyof E]: P extends typeof ENTRY | "staleTime" ? E[P] : never;
};

export function useQueries<const E extends readonly QueryEntry[]>(
  entries: E & { readonly [K in keyof E]: OnlyEntryProperties<E[K]> }
): { readonly [K in keyof E]: ResultOf<E[K]> } {
  // SAFETY: each result reads the data of the entry at the same position, and has fetchNextPage and
  // hasNextPage when that entry is infinite, as ResultOf says.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useResults(entries, undefined) as { readonly [K in keyof E]: ResultOf<E[K]> };
}
