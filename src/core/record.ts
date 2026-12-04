import type { Prediction } from "./optimistic.ts";
import type { QueryEntry } from "./types.ts";

export type Settled<T> =
  | { readonly kind: "empty" }
  | { readonly kind: "failed"; readonly error: unknown; readonly at: number }
  | {
      readonly kind: "data";
      readonly data: T;
      readonly at: number;
      readonly error?: unknown;
      readonly invalidated?: true;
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
  // oxlint-disable-next-line typescript/method-signature-style -- the method form makes `snapshot` bivariant, so a record of any data type fits `CacheRecord<unknown, unknown>`
  method(snapshot: Snapshot<T>, urgent: boolean): void;
}["method"];

export interface Observer<T> {
  readonly deliver: Deliver<T>;
  readonly receive: (prediction: Prediction) => void;
  readonly staleTime: () => number;
}

export interface CacheRecord<T, I> {
  readonly entry: QueryEntry<T, I>;
  settled: Settled<T>;
  invalidated: boolean;
  fetch: Fetch | null;
  readonly observers: Set<Observer<T>>;
  gc: ReturnType<typeof setTimeout> | undefined;
}

export function snapshotOf<T, I>({ settled, invalidated, fetch }: CacheRecord<T, I>): Snapshot<T> {
  return { settled, invalidated, fetch: fetch?.promise ?? null };
}

export function isStale<T>({ settled, invalidated }: Snapshot<T>, staleTime: number): boolean {
  if (settled.kind === "empty" || invalidated) {
    return true;
  }

  if (settled.kind === "failed") {
    return Date.now() - settled.at >= 1000;
  }

  return settled.invalidated === true || Date.now() - settled.at >= Math.max(1000, staleTime);
}
