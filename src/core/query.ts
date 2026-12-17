import type { Prediction } from "./optimistic.ts";
import type { QueryEntry, QueryScope } from "./types.ts";

export const MIN_SUSPENSE_TIME_MS = 1000;

export type Settled<T> =
  | { readonly kind: "empty" }
  | { readonly kind: "failed"; readonly error: unknown; readonly at: number }
  | {
      readonly kind: "data";
      readonly data: T;
      readonly at: number;
      readonly error?: unknown;
      readonly invalidated?: true;
      readonly removed?: true;
    };

export type SettledData<T> = Extract<Settled<T>, { readonly kind: "data" }>;

export interface Received {
  readonly settled: SettledData<unknown>;
  readonly gc: ReturnType<typeof setTimeout> | undefined;
}

export type FetchTarget = "refetch" | "next-page";

export interface Fetch {
  readonly promise: Promise<undefined>;
  readonly controller: AbortController;
  readonly target: FetchTarget;
  readonly resolve: (next: Promise<undefined>) => void;
}

export interface Snapshot<T> {
  readonly settled: Settled<T>;
  readonly invalidated: boolean;
  readonly fetch: Promise<undefined> | null;
}

type Deliver<T> = {
  // oxlint-disable-next-line typescript/method-signature-style -- the method form makes `snapshot` bivariant, so a query of any data type fits `Query<unknown, unknown>`
  method(snapshot: Snapshot<T>, urgent: boolean): void;
}["method"];

export interface Observer<T> {
  readonly deliver: Deliver<T>;
  readonly receive: (prediction: Prediction) => void;
  readonly staleTime: () => number;
}

export interface FetchingObserver {
  readonly scope: QueryScope | undefined;
  readonly value: boolean;
  readonly clears: number;
  readonly deliver: (fetching: boolean, urgent: boolean) => void;
}

export interface Query<T, I> {
  readonly entry: QueryEntry<T, I>;
  settled: Settled<T>;
  invalidated: boolean;
  fetch: Fetch | null;
  readonly observers: Set<Observer<T>>;
  gc: ReturnType<typeof setTimeout> | undefined;
}

export function getSnapshot<T, I>({ settled, invalidated, fetch }: Query<T, I>): Snapshot<T> {
  return { settled, invalidated, fetch: fetch?.promise ?? null };
}

export function isRemoved<T>(settled: Settled<T>): boolean {
  return settled.kind === "data" && settled.removed === true;
}

export function isStaleByTime<T>(
  { settled, invalidated }: Snapshot<T>,
  staleTime: number
): boolean {
  if (isRemoved(settled)) {
    return false;
  }

  if (settled.kind === "empty" || invalidated) {
    return true;
  }

  if (settled.kind === "failed") {
    return Date.now() - settled.at >= MIN_SUSPENSE_TIME_MS;
  }

  return (
    settled.invalidated === true ||
    Date.now() - settled.at >= Math.max(MIN_SUSPENSE_TIME_MS, staleTime || 0)
  );
}
