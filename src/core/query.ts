import type { Prediction } from "./optimistic.ts";
import type { QueryEntry } from "./types.ts";

export const MIN_SUSPENSE_TIME_MS = 1000;

export const SETTLED_EMPTY = 0;
export const SETTLED_FAILED = 1;
export const SETTLED_DATA = 2;

export const DATA_INVALIDATED = 0;
export const DATA_REMOVED = 1;

export type Settled<T> =
  | { readonly kind_: typeof SETTLED_EMPTY }
  | {
      readonly kind_: typeof SETTLED_FAILED;
      readonly error_: unknown;
      readonly errorUpdatedAt_: number;
    }
  | {
      readonly kind_: typeof SETTLED_DATA;
      readonly data_: T;
      readonly dataUpdatedAt_: number;
      readonly dataUpdateCount_?: number | undefined;
      readonly promise_?: Promise<unknown>;
      readonly error_?: unknown;
      readonly dataStatus_?: typeof DATA_INVALIDATED | typeof DATA_REMOVED;
    };

export const empty: Settled<never> = { kind_: SETTLED_EMPTY };

export type SettledData<T> = Extract<Settled<T>, { readonly kind_: typeof SETTLED_DATA }>;

export const FETCH_REFETCH = 0;
export const FETCH_NEXT_PAGE = 1;

export type FetchTarget = typeof FETCH_REFETCH | typeof FETCH_NEXT_PAGE;

export interface FetchFailure {
  readonly error_: unknown;
}

export interface Fetch {
  readonly promise_: Promise<FetchFailure | undefined>;
  readonly resolve_: (failure?: FetchFailure) => void;
  readonly abortController_: AbortController;
  readonly target_: FetchTarget;
}

export interface Snapshot<T> {
  readonly settled_: Settled<T>;
  readonly fetch_?: Promise<unknown> | undefined;
}

type Deliver<T> = {
  // oxlint-disable-next-line typescript/method-signature-style -- the method form makes `snapshot` bivariant, so a query of any data type fits `Query<unknown, unknown>`
  method(snapshot: Snapshot<T>, urgent: boolean): void;
}["method"];

export interface Observer<T> {
  readonly onQueryUpdate_: Deliver<T>;
  readonly receive_: (prediction: Prediction) => void;
  readonly staleTime_: () => number;
}

export interface Query<T, I> {
  readonly entry_: QueryEntry<T, I>;
  settled_: Settled<T>;
  fetch_: Fetch | null;
  readonly observers_: Set<Observer<T>>;
  gcTimeout_?: ReturnType<typeof setTimeout>;
}

export function getSnapshot<T, I>({ settled_, fetch_ }: Query<T, I>): Snapshot<T> {
  return { settled_, fetch_: fetch_?.promise_ };
}

export function isRemoved<T>(settled: Settled<T>): boolean {
  return settled.kind_ === SETTLED_DATA && settled.dataStatus_ === DATA_REMOVED;
}

export function isStaleByTime<T>({ settled_ }: Snapshot<T>, staleTime: number): boolean {
  if (settled_.kind_ === SETTLED_EMPTY) {
    return true;
  }

  if (settled_.kind_ === SETTLED_FAILED) {
    return Date.now() - settled_.errorUpdatedAt_ >= MIN_SUSPENSE_TIME_MS;
  }

  return (
    settled_.dataStatus_ !== DATA_REMOVED &&
    (settled_.dataStatus_ === DATA_INVALIDATED ||
      Date.now() - settled_.dataUpdatedAt_ >= Math.max(MIN_SUSPENSE_TIME_MS, staleTime || 0))
  );
}
