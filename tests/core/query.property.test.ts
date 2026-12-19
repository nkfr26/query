import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  SETTLED_DATA,
  SETTLED_EMPTY,
  SETTLED_FAILED,
  isStaleByTime,
} from "../../src/core/query.ts";
import type { Settled, Snapshot } from "../../src/core/query.ts";

const AT = 1_000_000;

const settledValues: fc.Arbitrary<Settled<number>> = fc.oneof(
  fc.constant({ kind_: SETTLED_EMPTY } as const),
  fc.constant({ kind_: SETTLED_FAILED, error_: new Error("failed"), errorUpdatedAt_: AT } as const),
  fc.constant({ kind_: SETTLED_DATA, data_: 1, dataUpdatedAt_: AT } as const),
  fc.constant({ kind_: SETTLED_DATA, data_: 1, dataUpdatedAt_: AT, isInvalidated_: true } as const),
  fc.constant({ kind_: SETTLED_DATA, data_: 1, dataUpdatedAt_: AT, removed_: true } as const)
);

const snapshots: fc.Arbitrary<Snapshot<number>> = fc.record({
  settled_: settledValues,
  isInvalidated_: fc.boolean(),
  fetch_: fc.constant(null),
});

const failedSnapshot: Snapshot<number> = {
  settled_: { kind_: SETTLED_FAILED, error_: new Error("failed"), errorUpdatedAt_: AT },
  isInvalidated_: false,
  fetch_: null,
};

const dataSnapshot: Snapshot<number> = {
  settled_: { kind_: SETTLED_DATA, data_: 1, dataUpdatedAt_: AT },
  isInvalidated_: false,
  fetch_: null,
};

const staleTimes = fc.oneof(fc.integer({ min: 0, max: 10_000_000 }), fc.constant(Infinity));

function staleAt(snapshot: Snapshot<number>, staleTime: number, now: number): boolean {
  vi.setSystemTime(now);

  return isStaleByTime(snapshot, staleTime);
}

function isRemoved({ settled_ }: Snapshot<number>): boolean {
  return settled_.kind_ === SETTLED_DATA && settled_.removed_ === true;
}

function isMarked(snapshot: Snapshot<number>): boolean {
  const { settled_, isInvalidated_ } = snapshot;

  return (
    !isRemoved(snapshot) &&
    (isInvalidated_ ||
      settled_.kind_ === SETTLED_EMPTY ||
      (settled_.kind_ === SETTLED_DATA && settled_.isInvalidated_ === true))
  );
}

describe("whether an entry is stale, for any state, staleTime, and time", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never goes back from stale to fresh as time passes", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fc.assert(
      fc.property(
        snapshots,
        staleTimes,
        fc.nat({ max: 20_000_000 }),
        fc.nat({ max: 20_000_000 }),
        (snapshot, staleTime, earlier, later) => {
          const [first, second] = [earlier, later].toSorted((a, b) => {
            return a - b;
          });

          expect(
            !staleAt(snapshot, staleTime, AT + (first ?? 0)) ||
              staleAt(snapshot, staleTime, AT + (second ?? 0))
          ).toBeTruthy();
        }
      ),
      { numRuns: 2000 }
    );
  });

  it("keeps a result for one second from its time, unless it is invalidated or missing, and removed data always", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fc.assert(
      fc.property(snapshots, staleTimes, fc.nat({ max: 999 }), (snapshot, staleTime, elapsed) => {
        expect(staleAt(snapshot, staleTime, AT + elapsed)).toBe(isMarked(snapshot));
      }),
      { numRuns: 2000 }
    );
  });

  it("then treats data as stale exactly once staleTime has passed, a failure at once, and removed data never", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fc.assert(
      fc.property(
        snapshots,
        staleTimes,
        fc.integer({ min: 1000, max: 20_000_000 }),
        (snapshot, staleTime, elapsed) => {
          const due =
            !isRemoved(snapshot) &&
            (snapshot.settled_.kind_ === SETTLED_FAILED || elapsed >= staleTime);

          expect(staleAt(snapshot, staleTime, AT + elapsed)).toBe(isMarked(snapshot) || due);
        }
      ),
      {
        numRuns: 2000,
        examples: [
          [failedSnapshot, 0, 1000],
          [dataSnapshot, 5000, 5000],
        ],
      }
    );
  });

  it("treats a staleTime of NaN as 0", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fc.assert(
      fc.property(snapshots, fc.nat({ max: 20_000_000 }), (snapshot, elapsed) => {
        expect(staleAt(snapshot, Number.NaN, AT + elapsed)).toBe(
          staleAt(snapshot, 0, AT + elapsed)
        );
      }),
      { numRuns: 2000 }
    );
  });
});
