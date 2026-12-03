/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- the hooks hold data of any entry; useQuery and useQueries give it the entry's type */
import { startTransition, use, useEffect, useEffectEvent, useState } from "react";

import type { QueryClientInternals } from "../core/client.ts";
import { isStale } from "../core/record.ts";
import type { Fetch, Settled, Snapshot } from "../core/record.ts";
import { share } from "../core/share.ts";
import { ENTRY, INTERNAL } from "../core/types.ts";
import type { QueryEntry } from "../core/types.ts";
import { useQueryClient } from "./provider.tsx";

export interface QueryResult<D, C = D> {
  readonly data: D;
  readonly confirmed: C;
  readonly error: unknown;
  readonly isFetching: boolean;
}

export type Select = (data: unknown) => unknown;

type DataSnapshot = Snapshot<unknown> & {
  readonly settled: Extract<Settled<unknown>, { readonly kind: "data" }>;
};

interface Delivered {
  readonly key: string;
  readonly snapshot: Snapshot<unknown>;
}

interface Slot {
  readonly tracked: Set<keyof QueryResult<unknown>>;
  selection:
    | { readonly data: unknown; readonly select: Select; readonly result: unknown }
    | undefined;
  delivered: Snapshot<unknown> | undefined;
}

interface Rendered {
  readonly entry: QueryEntry;
  readonly key: string;
  readonly slot: Slot;
  readonly snapshot: DataSnapshot;
}

const fulfilled: Promise<void> =
  /* @__PURE__ */
  Object.assign(Promise.resolve(), { status: "fulfilled", value: undefined });

function slotAt(slots: Slot[], index: number): Slot {
  return (slots[index] ??= { tracked: new Set(), selection: undefined, delivered: undefined });
}

function keyOf(entry: QueryEntry): string {
  return entry[ENTRY].key;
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
  select: Select | undefined
): QueryResult<unknown> {
  return {
    data: selected(slot, settled.data, select),
    confirmed: settled.data,
    error: settled.error,
    isFetching: fetch !== null,
  };
}

function changed(
  slot: Slot,
  previous: Snapshot<unknown> | undefined,
  next: Snapshot<unknown>,
  select: Select | undefined
): boolean {
  if (previous === undefined || !hasData(previous) || !hasData(next)) {
    return previous !== next;
  }

  const before = viewOf(slot, previous, select);
  const after = viewOf(slot, next, select);

  return [...slot.tracked].some((property) => {
    return !Object.is(before[property], after[property]);
  });
}

function advance(
  slot: Slot,
  previous: Snapshot<unknown> | undefined,
  next: Snapshot<unknown>,
  select: Select | undefined
): boolean {
  slot.delivered = next;

  return changed(slot, previous, next, select);
}

function withFetchOf(snapshot: Snapshot<unknown>) {
  return (previous: Snapshot<unknown> | undefined): Snapshot<unknown> => {
    return previous !== undefined && hasData(previous) && hasData(snapshot)
      ? { ...previous, fetch: snapshot.fetch }
      : snapshot;
  };
}

function track(slot: Slot, result: QueryResult<unknown>): QueryResult<unknown> {
  const { tracked } = slot;

  return {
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
}

export function useResults(
  entries: readonly QueryEntry[],
  select: Select | undefined
): QueryResult<unknown>[] {
  const client = useQueryClient();
  const { read, fetch } = client[INTERNAL];

  const [state, setState] = useState<readonly Delivered[]>(() => {
    return entries.map((entry) => {
      return { key: keyOf(entry), snapshot: read(entry) };
    });
  });

  // oxlint-disable-next-line react/hook-use-state -- the slots are one mutable object per component that is never replaced
  const [slots] = useState<Slot[]>(() => {
    return [];
  });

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

  const deliver = useEffectEvent(
    (
      slot: Slot,
      key: string,
      apply: (previous: Snapshot<unknown> | undefined) => Snapshot<unknown>,
      urgent: boolean
    ) => {
      if (!advance(slot, slot.delivered, apply(slot.delivered), select)) {
        return;
      }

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
            deliver(slot, key, withFetchOf(snapshot), true);
          }

          deliver(
            slot,
            key,
            () => {
              return snapshot;
            },
            false
          );
        },
        staleTime: () => {
          return staleTimeAt(index);
        },
      });
    });

    const latest = rendered.map(({ entry, key, slot, snapshot }) => {
      const current = read(entry);

      return { entry, key, snapshot: current, moved: advance(slot, snapshot, current, select) };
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

  return rendered.map(({ slot, snapshot }) => {
    return track(slot, viewOf(slot, snapshot, select));
  });
}

export function useQueries<const T extends readonly unknown[]>(entries: {
  readonly [K in keyof T]: QueryEntry<T[K]>;
}): { readonly [K in keyof T]: QueryResult<T[K]> } {
  // SAFETY: each result reads the data of the entry at the same position, and the mapped type gives
  // that entry's data type to the result.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useResults(entries, undefined) as { readonly [K in keyof T]: QueryResult<T[K]> };
}
