import { createEntry } from "./define-queries.ts";
import type { FetchingHook } from "./fetching.ts";
import type { HydrationHook } from "./hydration.ts";
import { createNotifier } from "./notify.ts";
import type { OptimisticHook } from "./optimistic.ts";
import {
  FETCH_REFETCH,
  MIN_SUSPENSE_TIME_MS,
  SETTLED_DATA,
  SETTLED_EMPTY,
  SETTLED_FAILED,
  getSnapshot,
  isRemoved,
} from "./query.ts";
import type { Fetch, FetchTarget, Observer, Query, Settled, Snapshot } from "./query.ts";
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
  ) => ReadonlyMap<string, Promise<undefined>>;
  readonly clears_: () => number;
  readonly queries_: ReadonlyMap<string, Query<unknown, unknown>>;
  readonly changed_: (query: Query<unknown, unknown>, dataChanged: boolean) => void;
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
  const { fetch_ } = query;
  query.fetch_ = null;
  fetch_?.abortController_.abort();

  return fetch_ !== null;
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

  const notifyData = createNotifier((query: Query<unknown, unknown>, urgent) => {
    const snapshot = getSnapshot(query);

    for (const observer of query.observers_) {
      observer.onQueryUpdate_(snapshot, urgent);
    }
  });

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
      isInvalidated_: false,
      fetch_: null,
      observers_: new Set(),
      gcTimeout_: undefined,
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

    return existing ?? add(entry, { kind_: SETTLED_EMPTY });
  }

  function setData<T, I>(
    query: Query<T, I>,
    data: T,
    promise?: Promise<undefined>
  ): readonly string[] {
    if (data === undefined) {
      return [];
    }

    const wasFetching = cancel(query);
    const { settled_ } = query;
    const previous = settled_.kind_ === SETTLED_DATA ? settled_.data_ : undefined;
    const next = freezeInDevelopment(replaceEqualDeep(previous, data));

    query.settled_ =
      promise === undefined
        ? { kind_: SETTLED_DATA, data_: next, dataUpdatedAt_: Date.now() }
        : { kind_: SETTLED_DATA, data_: next, dataUpdatedAt_: Date.now(), promise_: promise };
    query.isInvalidated_ = false;

    if (!Object.is(previous, next)) {
      notifyData(query, false);
    }

    if (wasFetching) {
      hooks.fetching_?.notify_(query.entry_, false);
    }

    scheduleGc(query);

    return [query.entry_[ENTRY].queryHash_];
  }

  function set<T, I>(
    scope: QueryEntry<T, I> | QueryDefinition<T, I>,
    value: T | Updater<T, I>
  ): readonly string[] {
    if (!isUpdater(value) && ENTRY in scope) {
      return value === undefined ? [] : setData(build(scope), value);
    }

    if (!(ENTRY in scope)) {
      hooks.hydration_?.invalidate_();
    }

    return findAll(scope).flatMap((query) => {
      const { entry_, settled_ } = query;

      return settled_.kind_ === SETTLED_DATA
        ? setData(
            query,
            isUpdater(value) ? value(settled_.data_, { input: entry_[ENTRY].input_ }) : value
          )
        : [];
    });
  }

  async function run<T, I>(query: Query<T, I>, fetch: Fetch) {
    const { definition_, input_, queryHash_ } = query.entry_[ENTRY];
    const { signal } = lifetime;
    const { settled_ } = query;
    let outcome: { readonly data_: T } | { readonly error_: unknown };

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

    query.fetch_ = null;
    hooks.fetching_?.notify_(query.entry_, false);

    if ("data_" in outcome) {
      setData(query, outcome.data_, Object.assign(fetch.promise_, { status: "fulfilled" }));

      return;
    }

    const current = query.settled_;
    const { error_ } = outcome;
    query.settled_ =
      current.kind_ === SETTLED_DATA
        ? { ...current, error_ }
        : { kind_: SETTLED_FAILED, error_, errorUpdatedAt_: Date.now() };

    if (current.kind_ !== SETTLED_DATA) {
      notifyData(query, false);
    }

    scheduleGc(query);

    attempt(() => {
      onError?.(error_, { entry: query.entry_, hasData: current.kind_ === SETTLED_DATA });
    });
  }

  function startFetch(query: Query<unknown, unknown>, target: FetchTarget = FETCH_REFETCH): Fetch {
    const controller = new AbortController();
    const { promise: rawPromise, resolve } = Promise.withResolvers<undefined>();

    const promise =
      process.env.NODE_ENV === "production"
        ? rawPromise
        : Object.assign(rawPromise, { displayName: query.entry_[ENTRY].queryHash_ });

    const fetch: Fetch = {
      promise_: promise,
      abortController_: controller,
      target_: target,
      resolve_: resolve,
    };

    const done = () => {
      resolve(undefined);
    };

    query.fetch_?.resolve_(promise);
    const wasFetching = cancel(query);
    controller.signal.addEventListener("abort", done);
    query.fetch_ = fetch;
    query.isInvalidated_ = false;
    clearTimeout(query.gcTimeout_);

    if (!wasFetching) {
      hooks.fetching_?.notify_(query.entry_, false);
    }

    void run(query, fetch).finally(done);

    return fetch;
  }

  async function fetchQuery<T, I>(entry: QueryEntry<T, I>): Promise<T> {
    const query = build(entry);
    const { signal } = lifetime;
    const cached = query.settled_;

    if (
      cached.kind_ === SETTLED_DATA &&
      (cached.removed_ === true ||
        (cached.isInvalidated_ !== true &&
          Math.max(0, Date.now() - cached.dataUpdatedAt_) < (entry.staleTime ?? staleTime)))
    ) {
      return cached.data_;
    }

    const fetch = query.fetch_ ?? startFetch(query);
    await fetch.promise_;
    signal.throwIfAborted();

    const { settled_ } = query;
    const deleted = queries.get(entry[ENTRY].queryHash_) !== query;

    if (deleted || settled_ === cached || settled_.kind_ === SETTLED_EMPTY) {
      throw fetch.abortController_.signal.aborted
        ? fetch.abortController_.signal.reason
        : AbortSignal.abort().reason;
    }

    if (!("error_" in settled_)) {
      return settled_.data_;
    }

    throw settled_.error_;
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

  function invalidateQuery(query: Query<unknown, unknown>): Promise<undefined> | undefined {
    if (query.settled_.kind_ === SETTLED_DATA) {
      query.settled_ = { ...query.settled_, isInvalidated_: true };
    }

    if (query.observers_.size > 0 || query.fetch_ !== null) {
      return startFetch(query).promise_;
    }

    query.isInvalidated_ = true;

    return undefined;
  }

  function invalidateQueries<T, I>(
    scopes: readonly (QueryScope | QueryDefinition<T, I> | undefined)[],
    classify: (entry: QueryEntry<T, I>) => InvalidateAction
  ): Map<string, Promise<undefined>> {
    const refetches = new Map<string, Promise<undefined>>();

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

  async function invalidate<T, I>(
    scope?: QueryScope | QueryDefinition<T, I>,
    options?: { readonly predicate: (entry: { readonly input: I }) => boolean }
  ): Promise<void> {
    const refetches = invalidateQueries([scope], (entry) => {
      const skips = attempt(() => {
        return options !== undefined && !options.predicate({ input: entry[ENTRY].input_ });
      });

      return skips === true ? INVALIDATE_SKIP : INVALIDATE_AWAIT;
    });

    await Promise.all(refetches.values());
  }

  function remove<T, I>(entry: QueryEntry<T, I>) {
    const [query] = findAll(entry);

    if (query === undefined) {
      return;
    }

    const wasFetching = cancel(query);

    if (wasFetching) {
      hooks.fetching_?.notify_(query.entry_, false);
    }

    const { settled_ } = query;

    if (query.observers_.size === 0) {
      clearTimeout(query.gcTimeout_);
      queries.delete(entry[ENTRY].queryHash_);
    } else if (settled_.kind_ === SETTLED_DATA) {
      query.settled_ = {
        kind_: SETTLED_DATA,
        data_: settled_.data_,
        dataUpdatedAt_: settled_.dataUpdatedAt_,
        removed_: true,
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
      const wasFetching = cancel(query);
      clearTimeout(query.gcTimeout_);

      if (wasFetching) {
        hooks.fetching_?.notify_(query.entry_, true);
      }

      if (query.observers_.size === 0) {
        queries.delete(key);
      } else {
        query.settled_ = { kind_: SETTLED_EMPTY };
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

        return query === undefined
          ? { settled_: { kind_: SETTLED_EMPTY }, isInvalidated_: false, fetch_: null }
          : getSnapshot(query);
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
      queries_: queries,
      changed_: (query, dataChanged) => {
        cancel(query);
        hooks.fetching_?.notify_(query.entry_, false);

        if (dataChanged) {
          notifyData(query, false);
        }

        scheduleGc(query);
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
