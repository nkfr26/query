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

export interface Fetch {
  readonly promise: Promise<void>;
  readonly controller: AbortController;
}

export interface Snapshot<T> {
  readonly settled: Settled<T>;
  readonly invalidated: boolean;
  readonly fetch: Promise<void> | null;
}

// The method form makes `snapshot` bivariant, so a record of any data type fits
// `CacheRecord<unknown, unknown>`.
export type Observer<T> = {
  // oxlint-disable-next-line typescript/method-signature-style
  method(snapshot: Snapshot<T>, urgent: boolean): void;
}["method"];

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
