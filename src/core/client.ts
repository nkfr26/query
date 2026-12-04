import { createEntry } from "./define.ts";
import { createNotifier } from "./notify.ts";
import { predictionFor } from "./optimistic.ts";
import type { OptimisticCall, Prediction } from "./optimistic.ts";
import { isStale, snapshotOf } from "./record.ts";
import type {
  CacheRecord,
  Fetch,
  FetchTarget,
  Observer,
  Received,
  Settled,
  Snapshot,
} from "./record.ts";
import { covers } from "./scope.ts";
import { share } from "./share.ts";
import { ENTRY, INTERNAL } from "./types.ts";
import type {
  MutationArgs,
  MutationDefinition,
  MutationError,
  MutationResult,
  QueryContext,
  QueryDefinition,
  QueryEntry,
  QueryScope,
  Register,
} from "./types.ts";

export type Updater<T, I> = (old: T, context: { readonly input: I }) => T;

interface QueryErrorContext {
  readonly entry: QueryEntry;
  readonly hasData: boolean;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- toError receives whatever the mutation's fn threw
export type ToError<E> = (error: unknown) => E;

interface MutationsOptions {
  readonly toError: ToError<MutationError>;
}

type Registered = Register extends { readonly mutationError: unknown } ? true : false;

export type QueryClientOptions = {
  readonly queries?: {
    readonly staleTime?: number;
    readonly gcTime?: number;
    readonly refetchOnWindowFocus?: boolean;
    readonly refetchOnReconnect?: boolean;
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- query errors reach onError as thrown
    readonly onError?: (error: unknown, context: QueryErrorContext) => void;
  };
} & (Registered extends true
  ? { readonly mutations: MutationsOptions }
  : { readonly mutations?: MutationsOptions });

export interface QueryClientInternals {
  readonly observe: <T>(entry: QueryEntry<T>, observer: Observer<T>) => () => void;
  readonly read: <T>(entry: QueryEntry<T>) => Snapshot<T>;
  readonly fetch: (entry: QueryEntry, target?: FetchTarget) => Fetch;
  readonly refetchStale: () => void;
  readonly set: <T, I>(
    scope: QueryEntry<T, I> | QueryDefinition<T, I>,
    value: T | Updater<T, I>
  ) => readonly string[];
  readonly invalidate: (
    scopes: readonly (QueryScope | undefined)[],
    skip: (entry: QueryEntry) => boolean,
    onRefetch?: (key: string, settled: Promise<void>) => void
  ) => Promise<void>;
  readonly hold: (call: OptimisticCall) => void;
  readonly release: (call: OptimisticCall) => void;
  readonly held: (entry: QueryEntry) => Prediction[];
  readonly clears: () => number;
  readonly records: ReadonlyMap<string, CacheRecord<unknown, unknown>>;
  readonly received: Map<string, Received>;
  readonly changed: (record: CacheRecord<unknown, unknown>) => void;
  readonly toError: ToError<MutationError> | undefined;
  readonly staleTime: number;
  readonly gcTime: number;
  readonly refetchOnWindowFocus: boolean;
  readonly refetchOnReconnect: boolean;
}

export interface QueryClient {
  readonly query: <T, I>(entry: QueryEntry<T, I>) => Promise<T>;
  readonly get: {
    <T, I>(entry: QueryEntry<T, I>): T | undefined;
    <T, I>(definition: QueryDefinition<T, I>): [QueryEntry<T, I>, T][];
  };
  readonly set: {
    <T, I>(entry: QueryEntry<T, I>, value: T | Updater<T, I>): void;
    <T, I>(definition: QueryDefinition<T, I>, updater: Updater<T, I>): void;
  };
  readonly invalidate: {
    (scope?: QueryScope): Promise<void>;
    <T, I>(
      definition: QueryDefinition<T, I>,
      options: { readonly predicate: (entry: { readonly input: I }) => boolean }
    ): Promise<void>;
  };
  readonly mutate: <I, T, E>(
    mutation: MutationDefinition<I, T, E>,
    ...call: MutationArgs<I>
  ) => Promise<MutationResult<T, E>>;
  readonly clear: () => void;
  readonly [INTERNAL]: QueryClientInternals;
}

const MAX_TIMEOUT = 2 ** 31 - 1;

export function gcDelay(time: number): number | undefined {
  return time === Infinity ? undefined : Math.min(Math.max(1000, time), MAX_TIMEOUT);
}

export function isUpdater<T, I>(value: T | Updater<T, I>): value is Updater<T, I> {
  return typeof value === "function";
}

function abort(record: CacheRecord<unknown, unknown>) {
  const { fetch } = record;
  record.fetch = null;
  fetch?.controller.abort();
}

async function settle(record: CacheRecord<unknown, unknown>): Promise<void> {
  const { fetch } = record;

  if (fetch !== null) {
    await fetch.promise;
    await settle(record);
  }
}

export function createQueryClient(
  ...args: Registered extends true ? [options: QueryClientOptions] : [options?: QueryClientOptions]
): QueryClient {
  const { queries = {}, mutations } = args[0] ?? {};
  const server = typeof window === "undefined";

  const {
    staleTime = 0,
    gcTime = server ? Infinity : 5 * 60 * 1000,
    refetchOnWindowFocus = true,
    refetchOnReconnect = true,
    onError,
  } = queries;

  const records = new Map<string, CacheRecord<unknown, unknown>>();
  const received = new Map<string, Received>();
  const calls = new Set<OptimisticCall>();
  let lifetime = new AbortController();
  let clears = 0;

  const notify = createNotifier((record: CacheRecord<unknown, unknown>, urgent) => {
    const snapshot = snapshotOf(record);

    for (const observer of record.observers) {
      observer.deliver(snapshot, urgent);
    }
  });

  function scheduleGc(record: CacheRecord<unknown, unknown>) {
    clearTimeout(record.gc);

    const { definition, key } = record.entry[ENTRY];
    const delay = gcDelay((server ? undefined : definition.gcTime) ?? gcTime);

    if (record.observers.size === 0 && record.fetch === null && delay !== undefined) {
      record.gc = setTimeout(() => {
        records.delete(key);
      }, delay);
    }
  }

  function addRecord<T, I>(entry: QueryEntry<T, I>, settled: Settled<T>): CacheRecord<T, I> {
    const { definition, input, key } = entry[ENTRY];

    const record: CacheRecord<T, I> = {
      entry: createEntry(definition, input),
      settled,
      invalidated: false,
      fetch: null,
      observers: new Set(),
      gc: undefined,
    };

    records.set(key, record);

    return record;
  }

  function claim(entry: QueryEntry): CacheRecord<unknown, unknown> | undefined {
    const { key } = entry[ENTRY];
    const arrived = received.get(key);

    if (arrived === undefined) {
      return undefined;
    }

    clearTimeout(arrived.gc);
    received.delete(key);
    const record = addRecord(entry, arrived.settled);
    scheduleGc(record);

    return record;
  }

  function recordsIn<T, I>(
    scope?: QueryScope | QueryEntry<T, I> | QueryDefinition<T, I>
  ): CacheRecord<T, I>[] {
    let found: CacheRecord<unknown, unknown>[];

    if (scope === undefined) {
      found = [...records.values()];
    } else if (ENTRY in scope) {
      const record = records.get(scope[ENTRY].key) ?? claim(scope);
      found = record === undefined ? [] : [record];
    } else {
      found = [...records.values()].filter(({ entry }) => {
        return covers(scope, entry);
      });
    }

    // SAFETY: a record's key names its definition and input, so the records in the scope of a
    // definition or an entry hold that definition's data and input types.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return found as CacheRecord<T, I>[];
  }

  function ensureRecord<T, I>(entry: QueryEntry<T, I>): CacheRecord<T, I> {
    const [existing] = recordsIn(entry);

    return existing ?? addRecord(entry, { kind: "empty" });
  }

  function write<T, I>(record: CacheRecord<T, I>, data: T): readonly string[] {
    if (data === undefined) {
      return [];
    }

    abort(record);

    const previous = record.settled.kind === "data" ? record.settled.data : undefined;
    record.settled = { kind: "data", data: share(previous, data), at: Date.now() };
    record.invalidated = false;
    notify(record, false);
    scheduleGc(record);

    return [record.entry[ENTRY].key];
  }

  function set<T, I>(
    scope: QueryEntry<T, I> | QueryDefinition<T, I>,
    value: T | Updater<T, I>
  ): readonly string[] {
    if (!isUpdater(value) && ENTRY in scope) {
      return write(ensureRecord(scope), value);
    }

    return recordsIn(scope).flatMap((record) => {
      const { entry, settled } = record;

      return settled.kind === "data"
        ? write(
            record,
            isUpdater(value) ? value(settled.data, { input: entry[ENTRY].input }) : value
          )
        : [];
    });
  }

  async function run<T, I>(record: CacheRecord<T, I>, fetch: Fetch) {
    const { definition, input, key } = record.entry[ENTRY];
    const { behavior } = definition;
    const { signal } = lifetime;
    const { settled } = record;
    let outcome: { readonly data: T } | { readonly error: unknown };

    const context: QueryContext = {
      signal: fetch.controller.signal,
      client: {
        ...client,
        set: (scope, value) => {
          if (!signal.aborted) {
            set(scope, value);
          }
        },
      },
    };

    try {
      const data = await (behavior === undefined
        ? definition.fn(input, context)
        : behavior.fetch(
            input,
            context,
            settled.kind === "data" ? settled.data : undefined,
            fetch.target
          ));

      outcome = data === undefined ? { error: new Error(`${key} returned undefined`) } : { data };
    } catch (error) {
      outcome = { error };
    }

    if (record.fetch !== fetch) {
      return;
    }

    record.fetch = null;

    if ("data" in outcome) {
      write(record, outcome.data);

      return;
    }

    const current = record.settled;
    const { error } = outcome;
    record.settled =
      current.kind === "data" ? { ...current, error } : { kind: "failed", error, at: Date.now() };
    notify(record, false);
    scheduleGc(record);
    onError?.(error, { entry: record.entry, hasData: current.kind === "data" });
  }

  function startFetch(
    record: CacheRecord<unknown, unknown>,
    target: FetchTarget = "refetch"
  ): Fetch {
    const controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers<undefined>();
    const fetch = { promise, controller, target, resolve };

    const done = () => {
      resolve(undefined);
    };

    record.fetch?.resolve(promise);
    abort(record);
    controller.signal.addEventListener("abort", done);
    record.fetch = fetch;
    record.invalidated = false;
    clearTimeout(record.gc);
    notify(record, true);
    void run(record, fetch).finally(done);

    return fetch;
  }

  async function query<T, I>(entry: QueryEntry<T, I>): Promise<T> {
    const record = ensureRecord(entry);
    const { signal } = lifetime;
    const cached = record.settled;

    if (
      cached.kind === "data" &&
      cached.invalidated !== true &&
      Date.now() - cached.at < (entry.staleTime ?? staleTime)
    ) {
      return cached.data;
    }

    if (record.fetch === null) {
      startFetch(record);
    }

    await settle(record);
    signal.throwIfAborted();

    const { settled } = record;

    if (settled.kind === "data" && !("error" in settled)) {
      return settled.data;
    }

    throw settled.kind === "empty" ? signal.reason : settled.error;
  }

  function get<T, I>(entry: QueryEntry<T, I>): T | undefined;
  function get<T, I>(definition: QueryDefinition<T, I>): [QueryEntry<T, I>, T][];
  function get<T, I>(
    scope: QueryEntry<T, I> | QueryDefinition<T, I>
  ): T | undefined | [QueryEntry<T, I>, T][] {
    const found = recordsIn(scope).flatMap(({ entry, settled }): [QueryEntry<T, I>, T][] => {
      return settled.kind === "data" ? [[entry, settled.data]] : [];
    });

    return ENTRY in scope ? found[0]?.[1] : found;
  }

  async function invalidateIn<T, I>(
    scopes: readonly (QueryScope | QueryDefinition<T, I> | undefined)[],
    skip: (entry: QueryEntry<T, I>) => boolean,
    onRefetch?: (key: string, settled: Promise<void>) => void
  ): Promise<void> {
    const refetches: Promise<void>[] = [];

    const targets = scopes.flatMap((scope) => {
      return recordsIn<T, I>(scope);
    });

    for (const [key, arrived] of received) {
      received.set(key, { ...arrived, settled: { ...arrived.settled, invalidated: true } });
    }

    for (const record of new Set(targets)) {
      if (!skip(record.entry)) {
        if (record.settled.kind === "data") {
          record.settled = { ...record.settled, invalidated: true };
        }

        if (record.observers.size > 0 || record.fetch !== null) {
          startFetch(record);
          const refetch = settle(record);
          refetches.push(refetch);
          onRefetch?.(record.entry[ENTRY].key, refetch);
        } else {
          record.invalidated = true;
        }
      }
    }

    await Promise.all(refetches);
  }

  async function invalidate<T, I>(
    scope?: QueryScope | QueryDefinition<T, I>,
    options?: { readonly predicate: (entry: { readonly input: I }) => boolean }
  ): Promise<void> {
    await invalidateIn([scope], (entry) => {
      return options !== undefined && !options.predicate({ input: entry[ENTRY].input });
    });
  }

  function held(entry: QueryEntry): Prediction[] {
    return [...calls].flatMap((call) => {
      return predictionFor(call, entry) ?? [];
    });
  }

  function clear() {
    clears += 1;
    lifetime.abort();
    lifetime = new AbortController();
    calls.clear();

    for (const { gc } of received.values()) {
      clearTimeout(gc);
    }

    received.clear();

    for (const [key, record] of records) {
      abort(record);
      clearTimeout(record.gc);

      if (record.observers.size === 0) {
        records.delete(key);
      } else {
        record.settled = { kind: "empty" };
        record.invalidated = false;
        notify(record, true);
      }
    }
  }

  const client: QueryClient = {
    query,
    get,
    set: (scope, value) => {
      set(scope, value);
    },
    invalidate,
    mutate: async (mutation, ...[call]) => {
      return await mutation[INTERNAL](client, call);
    },
    clear,
    [INTERNAL]: {
      observe: (entry, observer) => {
        const record = ensureRecord(entry);
        record.observers.add(observer);
        clearTimeout(record.gc);

        for (const prediction of held(entry)) {
          observer.receive(prediction);
        }

        return () => {
          record.observers.delete(observer);
          scheduleGc(record);
        };
      },
      read: (entry) => {
        const [record] = recordsIn(entry);

        return record === undefined
          ? { settled: { kind: "empty" }, invalidated: false, fetch: null }
          : snapshotOf(record);
      },
      fetch: (entry, target) => {
        const record = ensureRecord(entry);

        return record.fetch ?? startFetch(record, target);
      },
      refetchStale: () => {
        for (const record of records.values()) {
          const snapshot = snapshotOf(record);

          const stale = [...record.observers].some(({ staleTime: observerStaleTime }) => {
            return isStale(snapshot, observerStaleTime());
          });

          if (record.fetch === null && stale) {
            startFetch(record);
          }
        }
      },
      set,
      invalidate: invalidateIn,
      hold: (call) => {
        calls.add(call);

        const reached = call.sets.flatMap(({ scope }) => {
          return recordsIn(scope);
        });

        for (const record of new Set(reached)) {
          const prediction = predictionFor(call, record.entry);

          if (prediction !== undefined) {
            for (const observer of record.observers) {
              observer.receive(prediction);
            }
          }
        }
      },
      release: (call) => {
        calls.delete(call);
      },
      held,
      clears: () => {
        return clears;
      },
      records,
      received,
      changed: (record) => {
        notify(record, false);
        scheduleGc(record);
      },
      toError: mutations?.toError,
      staleTime,
      gcTime,
      refetchOnWindowFocus,
      refetchOnReconnect,
    },
  };

  return client;
}
