import { createEntry } from "./define-queries.ts";
import { createNotifier } from "./notify.ts";
import { predictionFor } from "./optimistic.ts";
import type { OptimisticLayer, Prediction } from "./optimistic.ts";
import { MIN_SUSPENSE_TIME_MS, getSnapshot, isRemoved, isStaleByTime } from "./query.ts";
import type {
  Fetch,
  FetchTarget,
  FetchingObserver,
  Observer,
  Query,
  Received,
  Settled,
  Snapshot,
} from "./query.ts";
import { attempt } from "./report-global-error.ts";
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
import { freezeInDevelopment, matchQuery, replaceEqualDeep } from "./utils.ts";

export type Updater<T, I> = (old: T, context: { readonly input: I }) => T;

interface QueryErrorContext {
  readonly entry: QueryEntry;
  readonly hasData: boolean;
}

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
    readonly onError?: (error: unknown, context: QueryErrorContext) => void;
  };
} & (Registered extends true
  ? { readonly mutations: MutationsOptions }
  : { readonly mutations?: MutationsOptions });

export interface QueryClientInternals {
  readonly observe: <T>(entry: QueryEntry<T>, observer: Observer<T>) => () => void;
  readonly observeFetching: (observer: FetchingObserver) => () => void;
  readonly isFetching: (scope?: QueryScope) => boolean;
  readonly read: <T>(entry: QueryEntry<T>) => Snapshot<T>;
  readonly fetch: (entry: QueryEntry, target?: FetchTarget) => Fetch;
  readonly refetchStale: () => void;
  readonly set: <T, I>(
    scope: QueryEntry<T, I> | QueryDefinition<T, I>,
    value: T | Updater<T, I>
  ) => readonly string[];
  readonly invalidate: (
    scopes: readonly (QueryScope | undefined)[],
    classify: (entry: QueryEntry) => "skip" | "invalidate" | "await"
  ) => ReadonlyMap<string, Promise<undefined>>;
  readonly hold: (call: OptimisticLayer) => () => void;
  readonly held: (entry: QueryEntry) => Prediction[];
  readonly clears: () => number;
  readonly queries: ReadonlyMap<string, Query<unknown, unknown>>;
  readonly received: Map<string, Received>;
  readonly changed: (query: Query<unknown, unknown>, dataChanged: boolean) => void;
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
  readonly remove: <T, I>(entry: QueryEntry<T, I>) => void;
  readonly clear: () => void;
  readonly [INTERNAL]: QueryClientInternals;
}

const MAX_TIMEOUT = 2 ** 31 - 1;

export function gcDelay(time: number): number | undefined {
  return time === Infinity
    ? undefined
    : Math.min(Math.max(MIN_SUSPENSE_TIME_MS, time || 0), MAX_TIMEOUT);
}

export function isUpdater<T, I>(value: T | Updater<T, I>): value is Updater<T, I> {
  return typeof value === "function";
}

function cancel(query: Query<unknown, unknown>): boolean {
  const { fetch } = query;
  query.fetch = null;
  fetch?.controller.abort();

  return fetch !== null;
}

export function createQueryClient(
  ...args: Registered extends true ? [options: QueryClientOptions] : [options?: QueryClientOptions]
): QueryClient {
  const { queries: defaultOptions = {}, mutations } = args[0] ?? {};
  const isServer = typeof window === "undefined";

  const {
    staleTime = 0,
    gcTime = isServer ? Infinity : 5 * 60 * 1000,
    refetchOnWindowFocus = true,
    refetchOnReconnect = true,
    onError,
  } = defaultOptions;

  const queries = new Map<string, Query<unknown, unknown>>();
  const received = new Map<string, Received>();

  const fetchingObservers = new Map<
    FetchingObserver,
    { readonly value: boolean; readonly urgent: boolean }
  >();

  const optimisticLayers = new Set<OptimisticLayer>();
  let lifetime = new AbortController();
  let generation = 0;

  function isFetching(scope?: QueryScope): boolean {
    if (scope === undefined) {
      return [...queries.values()].some((query) => {
        return query.fetch !== null;
      });
    }

    if (ENTRY in scope) {
      const query = queries.get(scope[ENTRY].key);

      return query !== undefined && query.fetch !== null;
    }

    return [...queries.values()].some((query) => {
      return query.fetch !== null && matchQuery(scope, query.entry);
    });
  }

  const notifyData = createNotifier((query: Query<unknown, unknown>, urgent) => {
    const snapshot = getSnapshot(query);

    for (const observer of query.observers) {
      observer.deliver(snapshot, urgent);
    }
  });

  const notifyFetching = createNotifier((observer: FetchingObserver, urgent) => {
    const state = fetchingObservers.get(observer);

    if (state === undefined) {
      return;
    }

    const next = isFetching(observer.scope);

    if (next !== state.value || (urgent && !state.urgent)) {
      fetchingObservers.set(observer, { value: next, urgent });
      observer.deliver(next, urgent);
    }
  });

  function notifyFetchingFor(entry: QueryEntry, urgent: boolean) {
    for (const observer of fetchingObservers.keys()) {
      if (observer.scope === undefined || matchQuery(observer.scope, entry)) {
        notifyFetching(observer, urgent);
      }
    }
  }

  function scheduleGc(query: Query<unknown, unknown>) {
    clearTimeout(query.gc);

    const { definition, key } = query.entry[ENTRY];

    const delay = isRemoved(query.settled)
      ? 0
      : gcDelay((isServer ? undefined : definition.gcTime) ?? gcTime);

    if (query.observers.size === 0 && query.fetch === null && delay !== undefined) {
      query.gc = setTimeout(() => {
        queries.delete(key);
      }, delay);
    }
  }

  function add<T, I>(entry: QueryEntry<T, I>, settled: Settled<T>): Query<T, I> {
    const { definition, input, key } = entry[ENTRY];

    const query: Query<T, I> = {
      entry: createEntry(definition, input),
      settled,
      invalidated: false,
      fetch: null,
      observers: new Set(),
      gc: undefined,
    };

    queries.set(key, query);

    return query;
  }

  function takeHydrationValue(entry: QueryEntry): Query<unknown, unknown> | undefined {
    const { key } = entry[ENTRY];
    const arrived = received.get(key);

    if (arrived === undefined) {
      return undefined;
    }

    clearTimeout(arrived.gc);
    received.delete(key);
    const query = add(entry, arrived.settled);
    scheduleGc(query);

    return query;
  }

  function findAll<T, I>(
    scope?: QueryScope | QueryEntry<T, I> | QueryDefinition<T, I>
  ): Query<T, I>[] {
    let found: Query<unknown, unknown>[];

    if (scope === undefined) {
      found = [...queries.values()];
    } else if (ENTRY in scope) {
      const query = queries.get(scope[ENTRY].key) ?? takeHydrationValue(scope);
      found = query === undefined ? [] : [query];
    } else {
      found = [...queries.values()].filter(({ entry }) => {
        return matchQuery(scope, entry);
      });
    }

    // SAFETY: a query's key names its definition and input, so the queries in the scope of a
    // definition or an entry hold that definition's data and input types.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return found as Query<T, I>[];
  }

  function build<T, I>(entry: QueryEntry<T, I>): Query<T, I> {
    const [existing] = findAll(entry);

    return existing ?? add(entry, { kind: "empty" });
  }

  function invalidateReceived() {
    for (const [key, arrived] of received) {
      received.set(key, { ...arrived, settled: { ...arrived.settled, invalidated: true } });
    }
  }

  function setData<T, I>(query: Query<T, I>, data: T): readonly string[] {
    if (data === undefined) {
      return [];
    }

    const wasFetching = cancel(query);
    const { settled } = query;
    const previous = settled.kind === "data" ? settled.data : undefined;
    const next = freezeInDevelopment(replaceEqualDeep(previous, data));

    query.settled = { kind: "data", data: next, at: Date.now() };
    query.invalidated = false;

    if (!Object.is(previous, next)) {
      notifyData(query, false);
    }

    if (wasFetching) {
      notifyFetchingFor(query.entry, false);
    }

    scheduleGc(query);

    return [query.entry[ENTRY].key];
  }

  function set<T, I>(
    scope: QueryEntry<T, I> | QueryDefinition<T, I>,
    value: T | Updater<T, I>
  ): readonly string[] {
    if (!isUpdater(value) && ENTRY in scope) {
      return value === undefined ? [] : setData(build(scope), value);
    }

    if (!(ENTRY in scope)) {
      invalidateReceived();
    }

    return findAll(scope).flatMap((query) => {
      const { entry, settled } = query;

      return settled.kind === "data"
        ? setData(
            query,
            isUpdater(value) ? value(settled.data, { input: entry[ENTRY].input }) : value
          )
        : [];
    });
  }

  async function run<T, I>(query: Query<T, I>, fetch: Fetch) {
    const { definition, input, key } = query.entry[ENTRY];
    const { signal } = lifetime;
    const { settled } = query;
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
      const data = await (definition.behavior === undefined
        ? definition.fn(input, context)
        : definition.behavior.fetch(
            input,
            context,
            settled.kind === "data" ? settled.data : undefined,
            fetch.target
          ));

      outcome = data === undefined ? { error: new Error(`${key} returned undefined`) } : { data };
    } catch (error) {
      outcome = { error };
    }

    if (query.fetch !== fetch) {
      return;
    }

    query.fetch = null;
    notifyFetchingFor(query.entry, false);

    if ("data" in outcome) {
      setData(query, outcome.data);

      return;
    }

    const current = query.settled;
    const { error } = outcome;
    query.settled =
      current.kind === "data" ? { ...current, error } : { kind: "failed", error, at: Date.now() };

    if (current.kind !== "data") {
      notifyData(query, false);
    }

    scheduleGc(query);

    attempt(() => {
      onError?.(error, { entry: query.entry, hasData: current.kind === "data" });
    });
  }

  function startFetch(query: Query<unknown, unknown>, target: FetchTarget = "refetch"): Fetch {
    const controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers<undefined>();
    const fetch = { promise, controller, target, resolve };

    const done = () => {
      resolve(undefined);
    };

    query.fetch?.resolve(promise);
    const wasFetching = cancel(query);
    controller.signal.addEventListener("abort", done);
    query.fetch = fetch;
    query.invalidated = false;
    clearTimeout(query.gc);

    if (!wasFetching) {
      notifyFetchingFor(query.entry, true);
    }

    void run(query, fetch).finally(done);

    return fetch;
  }

  async function fetchQuery<T, I>(entry: QueryEntry<T, I>): Promise<T> {
    const query = build(entry);
    const { signal } = lifetime;
    const cached = query.settled;

    if (
      cached.kind === "data" &&
      (cached.removed === true ||
        (cached.invalidated !== true &&
          Math.max(0, Date.now() - cached.at) < (entry.staleTime ?? staleTime)))
    ) {
      return cached.data;
    }

    const fetch = query.fetch ?? startFetch(query);
    await fetch.promise;
    signal.throwIfAborted();

    const { settled } = query;
    const deleted = queries.get(entry[ENTRY].key) !== query;

    if (deleted || settled === cached || settled.kind === "empty") {
      throw fetch.controller.signal.aborted
        ? fetch.controller.signal.reason
        : AbortSignal.abort().reason;
    }

    if (!("error" in settled)) {
      return settled.data;
    }

    throw settled.error;
  }

  function get<T, I>(entry: QueryEntry<T, I>): T | undefined;
  function get<T, I>(definition: QueryDefinition<T, I>): [QueryEntry<T, I>, T][];
  function get<T, I>(
    scope: QueryEntry<T, I> | QueryDefinition<T, I>
  ): T | undefined | [QueryEntry<T, I>, T][] {
    const found = findAll(scope).flatMap(({ entry, settled }): [QueryEntry<T, I>, T][] => {
      return settled.kind === "data" ? [[entry, settled.data]] : [];
    });

    return ENTRY in scope ? found[0]?.[1] : found;
  }

  function invalidateQuery(query: Query<unknown, unknown>): Promise<undefined> | undefined {
    if (query.settled.kind === "data") {
      query.settled = { ...query.settled, invalidated: true };
    }

    if (query.observers.size > 0 || query.fetch !== null) {
      return startFetch(query).promise;
    }

    query.invalidated = true;

    return undefined;
  }

  function invalidateQueries<T, I>(
    scopes: readonly (QueryScope | QueryDefinition<T, I> | undefined)[],
    classify: (entry: QueryEntry<T, I>) => "skip" | "invalidate" | "await"
  ): Map<string, Promise<undefined>> {
    const refetches = new Map<string, Promise<undefined>>();

    const targets = scopes.flatMap((scope) => {
      return findAll<T, I>(scope);
    });

    invalidateReceived();

    for (const query of new Set(targets)) {
      const action = isRemoved(query.settled) ? "skip" : classify(query.entry);
      const refetch = action === "skip" ? undefined : invalidateQuery(query);

      if (action === "await" && refetch !== undefined) {
        refetches.set(query.entry[ENTRY].key, refetch);
      }
    }

    return refetches;
  }

  async function invalidate<T, I>(
    scope?: QueryScope | QueryDefinition<T, I>,
    options?: { readonly predicate: (entry: { readonly input: I }) => boolean }
  ): Promise<void> {
    const refetches = invalidateQueries([scope], (entry) => {
      const skips = attempt(() => {
        return options !== undefined && !options.predicate({ input: entry[ENTRY].input });
      });

      return skips === true ? "skip" : "await";
    });

    await Promise.all(refetches.values());
  }

  function held(entry: QueryEntry): Prediction[] {
    return [...optimisticLayers].flatMap((call) => {
      return predictionFor(call, entry) ?? [];
    });
  }

  function remove<T, I>(entry: QueryEntry<T, I>) {
    const [query] = findAll(entry);

    if (query === undefined) {
      return;
    }

    const wasFetching = cancel(query);

    if (wasFetching) {
      notifyFetchingFor(query.entry, false);
    }

    const { settled } = query;

    if (query.observers.size === 0) {
      clearTimeout(query.gc);
      queries.delete(entry[ENTRY].key);
    } else if (settled.kind === "data") {
      query.settled = { kind: "data", data: settled.data, at: settled.at, removed: true };
    }
  }

  function clear() {
    generation += 1;
    lifetime.abort();
    lifetime = new AbortController();
    optimisticLayers.clear();

    for (const { gc } of received.values()) {
      clearTimeout(gc);
    }

    received.clear();

    for (const [key, query] of queries) {
      const wasFetching = cancel(query);
      clearTimeout(query.gc);

      if (wasFetching) {
        notifyFetchingFor(query.entry, true);
      }

      if (query.observers.size === 0) {
        queries.delete(key);
      } else {
        query.settled = { kind: "empty" };
        notifyData(query, true);
      }
    }
  }

  const client: QueryClient = {
    query: fetchQuery,
    get,
    set: (scope, value) => {
      set(scope, value);
    },
    invalidate,
    mutate: async (mutation, ...[call]) => {
      return await mutation[INTERNAL](client, call);
    },
    remove,
    clear,
    [INTERNAL]: {
      observe: (entry, observer) => {
        const query = build(entry);
        query.observers.add(observer);
        clearTimeout(query.gc);

        for (const prediction of held(entry)) {
          observer.receive(prediction);
        }

        return () => {
          query.observers.delete(observer);
          scheduleGc(query);
        };
      },
      observeFetching: (observer) => {
        const value = isFetching(observer.scope);
        const urgent = value === observer.value || value || observer.clears !== generation;
        fetchingObservers.set(observer, { value, urgent });

        if (value !== observer.value) {
          observer.deliver(value, urgent);
        }

        return () => {
          fetchingObservers.delete(observer);
        };
      },
      isFetching,
      read: (entry) => {
        const [query] = findAll(entry);

        return query === undefined
          ? { settled: { kind: "empty" }, invalidated: false, fetch: null }
          : getSnapshot(query);
      },
      fetch: (entry, target) => {
        const query = build(entry);

        return query.fetch ?? startFetch(query, target);
      },
      refetchStale: () => {
        for (const query of queries.values()) {
          const snapshot = getSnapshot(query);

          const stale = [...query.observers].some(({ staleTime: observerStaleTime }) => {
            return isStaleByTime(snapshot, observerStaleTime());
          });

          if (query.fetch === null && stale) {
            startFetch(query);
          }
        }
      },
      set,
      invalidate: invalidateQueries,
      hold: (call) => {
        optimisticLayers.add(call);

        const reached = new Map<Query<unknown, unknown>, Prediction>();

        for (const { scope, updater } of call.sets) {
          for (const query of findAll(scope)) {
            const updaters = reached.get(query)?.updaters ?? [];
            reached.set(query, { call, updaters: [...updaters, updater] });
          }
        }

        for (const [{ observers }, prediction] of reached) {
          for (const observer of observers) {
            observer.receive(prediction);
          }
        }

        return () => {
          optimisticLayers.delete(call);
        };
      },
      held,
      clears: () => {
        return generation;
      },
      queries,
      received,
      changed: (query, dataChanged) => {
        if (dataChanged) {
          notifyData(query, false);
        }

        scheduleGc(query);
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
