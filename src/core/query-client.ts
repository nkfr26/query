import { createEntry } from "./define-queries.ts";
import type { FetchingHook } from "./fetching.ts";
import type { HydrationHook } from "./hydration.ts";
import { createNotifier } from "./notify.ts";
import type { OptimisticHook } from "./optimistic.ts";
import {
  DATA_INVALIDATED,
  DATA_REMOVED,
  FETCH_NEXT_PAGE,
  FETCH_REFETCH,
  MIN_SUSPENSE_TIME_MS,
  SETTLED_DATA,
  SETTLED_FAILED,
  empty,
  getSnapshot,
  isRemoved,
} from "./query.ts";
import type {
  Fetch,
  FetchFailure,
  FetchTarget,
  Observer,
  Query,
  Settled,
  SettledData,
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

export interface ClientHooks {
  fetching_?: FetchingHook;
  hydration_?: HydrationHook;
  optimistic_?: OptimisticHook;
}

export const INVALIDATE_SKIP = 0;
export const INVALIDATE_ONLY = 1;
export const INVALIDATE_AWAIT = 2;

export type InvalidateAction =
  | typeof INVALIDATE_SKIP
  | typeof INVALIDATE_ONLY
  | typeof INVALIDATE_AWAIT;

type SetDataOptions = Partial<Pick<SettledData<unknown>, "dataUpdatedAt_" | "promise_">>;

export interface QueryClientInternals {
  readonly observe_: <T>(entry: QueryEntry<T>, observer: Observer<T>) => () => void;
  readonly read_: <T>(entry: QueryEntry<T>) => Snapshot<T>;
  readonly fetch_: (entry: QueryEntry, target?: FetchTarget) => Fetch;
  readonly set_: <T, I>(
    scope: QueryEntry<T, I> | QueryDefinition<T, I>,
    value: T | Updater<T, I>
  ) => readonly string[];
  readonly invalidate_: (
    scopes: readonly (QueryScope | undefined)[],
    classify: (entry: QueryEntry) => InvalidateAction
  ) => ReadonlyMap<string, Promise<unknown>>;
  readonly clears_: () => number;
  readonly dataUpdateCount_: () => number;
  readonly queries_: ReadonlyMap<string, Query<unknown, unknown>>;
  readonly receiveData_: (
    query: Query<unknown, unknown>,
    data: unknown,
    options: SetDataOptions
  ) => void;
  readonly toError_: ToError<MutationError> | undefined;
  readonly staleTime_: number;
  readonly gcTime_: number;
  readonly refetchOnWindowFocus_: boolean;
  readonly refetchOnReconnect_: boolean;
  readonly hooks_: ClientHooks;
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
  readonly invalidate: (scope?: QueryScope) => Promise<void>;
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

function pendingThenable(queryHash: string): Pick<Fetch, "promise_" | "resolve_"> {
  const { promise, resolve } = Promise.withResolvers<FetchFailure | undefined>();

  return {
    promise_:
      process.env.NODE_ENV === "production"
        ? promise
        : Object.assign(promise, { displayName: queryHash }),
    resolve_: resolve,
  };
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

  const hooks: ClientHooks = {};

  let lifetime = new AbortController();
  let generation = 0;
  let dataUpdateCount = 0;

  const notifyData = createNotifier((query: Query<unknown, unknown>, urgent) => {
    const snapshot = getSnapshot(query);

    for (const observer of query.observers_) {
      observer.onQueryUpdate_(snapshot, urgent);
    }
  });

  function setFetch(query: Query<unknown, unknown>, next: Fetch | null, cleared = false) {
    query.fetch_ = next;

    if (next === null) {
      hooks.optimistic_?.release_(query.entry_);
    }

    hooks.fetching_?.notify_(query.entry_, cleared);
  }

  function cancel(query: Query<unknown, unknown>, cleared?: boolean) {
    const { fetch_ } = query;

    if (fetch_ !== null) {
      setFetch(query, null, cleared);
      fetch_.resolve_();
      fetch_.abortController_.abort();
    }
  }

  function scheduleGc(query: Query<unknown, unknown>) {
    clearTimeout(query.gcTimeout_);

    const { definition_, queryHash_ } = query.entry_[ENTRY];

    const delay = isRemoved(query.settled_)
      ? 0
      : gcDelay((isServer ? undefined : definition_.gcTime_) ?? gcTime);

    if (query.observers_.size === 0 && query.fetch_ === null && delay !== undefined) {
      query.gcTimeout_ = setTimeout(() => {
        queries.delete(queryHash_);
      }, delay);
    }
  }

  function add<T, I>(entry: QueryEntry<T, I>, settled: Settled<T>): Query<T, I> {
    const { definition_, input_, queryHash_ } = entry[ENTRY];

    const query: Query<T, I> = {
      entry_: createEntry(definition_, input_),
      settled_: settled,
      fetch_: null,
      observers_: new Set(),
    };

    queries.set(queryHash_, query);

    return query;
  }

  function takeHydrationValue(entry: QueryEntry): Query<unknown, unknown> | undefined {
    const settled = hooks.hydration_?.take_(entry[ENTRY].queryHash_);

    if (settled === undefined) {
      return undefined;
    }

    const query = add(entry, settled);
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
      const query = queries.get(scope[ENTRY].queryHash_) ?? takeHydrationValue(scope);
      found = query === undefined ? [] : [query];
    } else {
      found = [...queries.values()].filter(({ entry_ }) => {
        return matchQuery(scope, entry_);
      });
    }

    // SAFETY: a query's key names its definition and input, so the queries in the scope of a
    // definition or an entry hold that definition's data and input types.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return found as Query<T, I>[];
  }

  function build<T, I>(entry: QueryEntry<T, I>): Query<T, I> {
    const [existing] = findAll(entry);

    return existing ?? add(entry, empty);
  }

  function setData<T, I>(query: Query<T, I>, data: T, options?: SetDataOptions): string {
    const { settled_ } = query;
    const previous = settled_.kind_ === SETTLED_DATA ? settled_.data_ : undefined;
    const next = freezeInDevelopment(replaceEqualDeep(previous, data));

    dataUpdateCount += 1;

    query.settled_ = {
      kind_: SETTLED_DATA,
      data_: next,
      dataUpdatedAt_: Date.now(),
      dataUpdateCount_: dataUpdateCount,
      ...options,
    };

    notifyData(query);
    scheduleGc(query);

    return query.entry_[ENTRY].queryHash_;
  }

  function write<T, I>(query: Query<T, I>, data: T): string {
    cancel(query);

    return setData(query, data);
  }

  function set<T, I>(
    scope: QueryEntry<T, I> | QueryDefinition<T, I>,
    value: T | Updater<T, I>
  ): readonly string[] {
    if (!isUpdater(value) && ENTRY in scope) {
      return value === undefined ? [] : [write(build(scope), value)];
    }

    if (!(ENTRY in scope)) {
      hooks.hydration_?.invalidate_();
    }

    const written: string[] = [];

    for (const query of findAll(scope)) {
      const { entry_, settled_ } = query;

      if (settled_.kind_ === SETTLED_DATA) {
        const data = isUpdater(value)
          ? value(settled_.data_, { input: entry_[ENTRY].input_ })
          : value;

        if (data !== undefined) {
          written.push(write(query, data));
        }
      }
    }

    return written;
  }

  async function run<T, I>(query: Query<T, I>, fetch: Fetch) {
    const { definition_, input_, queryHash_ } = query.entry_[ENTRY];
    const { signal } = lifetime;
    const { settled_ } = query;
    let outcome: { readonly data_: T } | FetchFailure;

    const context: QueryContext = {
      signal: fetch.abortController_.signal,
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
      const data = await (definition_.behavior_ === undefined
        ? definition_.fn_(input_, context)
        : definition_.behavior_.fetch_(
            input_,
            context,
            settled_.kind_ === SETTLED_DATA ? settled_.data_ : undefined,
            fetch.target_
          ));

      outcome =
        data === undefined
          ? { error_: new Error(`${queryHash_} returned undefined`) }
          : { data_: data };
    } catch (error) {
      outcome = { error_: error };
    }

    if (query.fetch_ !== fetch) {
      return;
    }

    setFetch(query, null);

    if ("data_" in outcome) {
      fetch.resolve_();

      setData(query, outcome.data_, {
        promise_: Object.assign(fetch.promise_, { status: "fulfilled" }),
      });

      return;
    }

    fetch.resolve_(outcome);
    const current = query.settled_;
    const { error_ } = outcome;
    query.settled_ =
      current.kind_ === SETTLED_DATA
        ? { ...current, error_ }
        : { kind_: SETTLED_FAILED, error_, errorUpdatedAt_: Date.now() };

    notifyData(query);
    scheduleGc(query);

    attempt(() => {
      onError?.(error_, { entry: query.entry_, hasData: current.kind_ === SETTLED_DATA });
    });
  }

  function startFetch(query: Query<unknown, unknown>, target: FetchTarget = FETCH_REFETCH): Fetch {
    const { fetch_: replaced } = query;

    const { promise_, resolve_ } = replaced ?? pendingThenable(query.entry_[ENTRY].queryHash_);

    const fetch: Fetch = {
      promise_,
      resolve_,
      abortController_: new AbortController(),
      target_: target,
    };

    setFetch(query, fetch);
    replaced?.abortController_.abort();
    clearTimeout(query.gcTimeout_);

    void run(query, fetch);

    return fetch;
  }

  async function fetchQuery<T, I>(entry: QueryEntry<T, I>): Promise<T> {
    const query = build(entry);
    const { signal } = lifetime;
    const cached = query.settled_;

    if (
      cached.kind_ === SETTLED_DATA &&
      (cached.dataStatus_ === DATA_REMOVED ||
        (cached.dataStatus_ === undefined &&
          Math.max(0, Date.now() - cached.dataUpdatedAt_) < (entry.staleTime ?? staleTime)))
    ) {
      return cached.data_;
    }

    const fetch = query.fetch_ ?? startFetch(query);
    const failure = await fetch.promise_;
    signal.throwIfAborted();

    if (queries.get(entry[ENTRY].queryHash_) === query) {
      if (failure !== undefined) {
        throw failure.error_;
      }

      if (query.settled_.kind_ === SETTLED_DATA) {
        return query.settled_.data_;
      }
    }

    throw fetch.abortController_.signal.aborted
      ? fetch.abortController_.signal.reason
      : AbortSignal.abort().reason;
  }

  function get<T, I>(entry: QueryEntry<T, I>): T | undefined;
  function get<T, I>(definition: QueryDefinition<T, I>): [QueryEntry<T, I>, T][];
  function get<T, I>(
    scope: QueryEntry<T, I> | QueryDefinition<T, I>
  ): T | undefined | [QueryEntry<T, I>, T][] {
    const found = findAll(scope).flatMap(({ entry_, settled_ }): [QueryEntry<T, I>, T][] => {
      return settled_.kind_ === SETTLED_DATA ? [[entry_, settled_.data_]] : [];
    });

    return ENTRY in scope ? found[0]?.[1] : found;
  }

  function invalidateQuery(query: Query<unknown, unknown>): Promise<unknown> | undefined {
    const { settled_ } = query;

    query.settled_ =
      settled_.kind_ === SETTLED_DATA ? { ...settled_, dataStatus_: DATA_INVALIDATED } : empty;

    if (query.observers_.size > 0 || query.fetch_ !== null) {
      return startFetch(query).promise_;
    }

    return undefined;
  }

  function invalidateQueries<T, I>(
    scopes: readonly (QueryScope | QueryDefinition<T, I> | undefined)[],
    classify: (entry: QueryEntry<T, I>) => InvalidateAction
  ): Map<string, Promise<unknown>> {
    const refetches = new Map<string, Promise<unknown>>();

    const targets = scopes.flatMap((scope) => {
      return findAll<T, I>(scope);
    });

    hooks.hydration_?.invalidate_();

    for (const query of new Set(targets)) {
      const action = isRemoved(query.settled_) ? INVALIDATE_SKIP : classify(query.entry_);
      const refetch = action === INVALIDATE_SKIP ? undefined : invalidateQuery(query);

      if (action === INVALIDATE_AWAIT && refetch !== undefined) {
        refetches.set(query.entry_[ENTRY].queryHash_, refetch);
      }
    }

    return refetches;
  }

  async function invalidate(scope?: QueryScope): Promise<void> {
    const refetches = invalidateQueries([scope], () => {
      return INVALIDATE_AWAIT;
    });

    await Promise.all(refetches.values());
  }

  function remove<T, I>(entry: QueryEntry<T, I>) {
    const [query] = findAll(entry);

    if (query === undefined) {
      return;
    }

    cancel(query);

    const { settled_ } = query;

    if (query.observers_.size === 0) {
      clearTimeout(query.gcTimeout_);
      queries.delete(entry[ENTRY].queryHash_);
    } else if (settled_.kind_ === SETTLED_DATA) {
      query.settled_ = {
        kind_: SETTLED_DATA,
        data_: settled_.data_,
        dataUpdatedAt_: settled_.dataUpdatedAt_,
        dataUpdateCount_: settled_.dataUpdateCount_,
        dataStatus_: DATA_REMOVED,
      };
    }
  }

  function clear() {
    generation += 1;
    lifetime.abort();
    lifetime = new AbortController();
    hooks.optimistic_?.clear_();
    hooks.hydration_?.clear_();

    for (const [key, query] of queries) {
      cancel(query, true);
      clearTimeout(query.gcTimeout_);

      if (query.observers_.size === 0) {
        queries.delete(key);
      } else {
        query.settled_ = empty;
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
      observe_: (entry, observer) => {
        const query = build(entry);
        query.observers_.add(observer);
        clearTimeout(query.gcTimeout_);

        if (hooks.optimistic_ !== undefined) {
          for (const prediction of hooks.optimistic_.held_(entry)) {
            observer.receive_(prediction);
          }
        }

        return () => {
          query.observers_.delete(observer);
          scheduleGc(query);
        };
      },
      read_: (entry) => {
        const [query] = findAll(entry);

        return query === undefined ? { settled_: empty } : getSnapshot(query);
      },
      fetch_: (entry, target) => {
        const query = build(entry);

        return query.fetch_ ?? startFetch(query, target);
      },
      set_: set,
      invalidate_: invalidateQueries,
      clears_: () => {
        return generation;
      },
      dataUpdateCount_: () => {
        return dataUpdateCount;
      },
      queries_: queries,
      receiveData_: (query, data, options) => {
        if (query.fetch_?.target_ === FETCH_NEXT_PAGE) {
          cancel(query);
        }

        setData(query, data, options);
      },
      toError_: mutations?.toError,
      staleTime_: staleTime,
      gcTime_: gcTime,
      refetchOnWindowFocus_: refetchOnWindowFocus,
      refetchOnReconnect_: refetchOnReconnect,
      hooks_: hooks,
    },
  };

  return client;
}
