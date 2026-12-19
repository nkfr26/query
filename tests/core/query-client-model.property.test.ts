import { setImmediate as flushPromises } from "node:timers/promises";

import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { refetchStale } from "../../src/core/focus.ts";
import { hydrate } from "../../src/core/hydration.ts";
import { SETTLED_DATA } from "../../src/core/query.ts";
import { ENTRY, INTERNAL } from "../../src/core/types.ts";
import { matchQuery } from "../../src/core/utils.ts";
import { defineQueries } from "../../src/index.ts";
import type { QueryClient, QueryEntry, QueryScope } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";

const ERA = 1000;

function universe() {
  const calls: {
    readonly key: string;
    readonly era: number;
    readonly call: PromiseWithResolvers<number>;
  }[] = [];

  let era = 0;

  const fetchValue = async (id: number) => {
    const call = Promise.withResolvers<number>();
    calls.push({ key: String(id), era, call });

    return await call.promise;
  };

  const a = defineQueries("a", {
    one: { fn: fetchValue, gcTime: 2000 },
    two: { fn: fetchValue, staleTime: Infinity },
  });

  const b = defineQueries("b", { one: fetchValue });
  const entries = [a.one(1), a.one(2), a.two(1), b.one(1)] as const;
  const scopes: (QueryScope | undefined)[] = [undefined, a, b, a.one, a.two, b.one, ...entries];

  return {
    calls,
    entries,
    scopes,
    definitions: [a.one, a.two, b.one],
    era: () => {
      return era;
    },
    nextEra: () => {
      era += 1;
    },
  };
}

type EntryIndex = 0 | 1 | 2 | 3;

interface StepArgs {
  readonly query: { readonly entry: EntryIndex };
  readonly settle: { readonly call: number; readonly ok: boolean };
  readonly set: { readonly entry: EntryIndex };
  readonly setDefinition: { readonly definition: number };
  readonly invalidate: { readonly scope: number };
  readonly observe: { readonly entry: EntryIndex };
  readonly unobserve: { readonly entry: EntryIndex };
  readonly hydrate: { readonly entry: EntryIndex; readonly age: number };
  readonly remove: { readonly entry: EntryIndex };
  readonly refetchStale: unknown;
  readonly advance: { readonly ms: number };
  readonly clear: unknown;
}

type StepOf<K extends keyof StepArgs> = {
  readonly [P in K]: { readonly kind: P } & StepArgs[P];
}[K];

type Step = StepOf<keyof StepArgs>;

type StepHandlers = { readonly [K in keyof StepArgs]: (step: StepOf<K>) => void };

function applyStep<K extends keyof StepArgs>(handlers: StepHandlers, kind: K, step: StepOf<K>) {
  handlers[kind](step);
}

const entryIndex = fc.constantFrom(0, 1, 2, 3);

const steps: fc.Arbitrary<Step[]> = fc.array(
  fc.oneof(
    fc.record({ kind: fc.constant("query"), entry: entryIndex }),
    fc.record({ kind: fc.constant("settle"), call: fc.nat(), ok: fc.boolean() }),
    fc.record({ kind: fc.constant("settle"), call: fc.nat(), ok: fc.boolean() }),
    fc.record({ kind: fc.constant("set"), entry: entryIndex }),
    fc.record({ kind: fc.constant("setDefinition"), definition: fc.nat({ max: 2 }) }),
    fc.record({ kind: fc.constant("invalidate"), scope: fc.nat({ max: 10 }) }),
    fc.record({ kind: fc.constant("observe"), entry: entryIndex }),
    fc.record({ kind: fc.constant("unobserve"), entry: entryIndex }),
    fc.record({ kind: fc.constant("hydrate"), entry: entryIndex, age: fc.nat({ max: 3000 }) }),
    fc.record({ kind: fc.constant("remove"), entry: entryIndex }),
    fc.record({ kind: fc.constant("refetchStale") }),
    fc.record({ kind: fc.constant("advance"), ms: fc.constantFrom(0, 500, 1500, 3000, 400_000) }),
    fc.record({ kind: fc.constant("clear") })
  ),
  { maxLength: 40, size: "medium" }
);

interface View {
  readonly data: number | undefined;
  readonly marked: boolean;
  readonly markable: boolean;
  readonly removed: boolean;
  readonly fetching: boolean;
}

const absent: View = {
  data: undefined,
  marked: false,
  markable: false,
  removed: false,
  fetching: false,
};

function viewOf(client: QueryClient, entry: QueryEntry): View {
  const query = client[INTERNAL].queries_.get(entry[ENTRY].queryHash_);

  if (query === undefined) {
    return absent;
  }

  const { settled_, isInvalidated_, fetch_ } = query;

  if (settled_.kind_ !== SETTLED_DATA) {
    return { ...absent, marked: isInvalidated_, fetching: fetch_ !== null };
  }

  return {
    // SAFETY: every value this test writes to the cache is a number.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    data: settled_.data_ as number,
    marked: isInvalidated_ || settled_.isInvalidated_ === true,
    markable: settled_.removed_ !== true,
    removed: settled_.removed_ === true,
    fetching: fetch_ !== null,
  };
}

function observe(client: QueryClient, entry: QueryEntry): () => void {
  return client[INTERNAL].observe_(entry, {
    onQueryUpdate_: () => {},
    receive_: () => {},
    staleTime_: () => {
      return 0;
    },
  });
}

type World = ReturnType<typeof universe>;

interface Moment {
  readonly step: Step;
  readonly invalidated: QueryScope | "all" | undefined;
  readonly before: readonly View[];
  readonly after: readonly View[];
  readonly shown: readonly boolean[];
  readonly resolved: readonly EntryIndex[];
}

function violations(client: QueryClient, world: World, moment: Moment): string[] {
  const { queries_, hooks_ } = client[INTERNAL];
  const received = hooks_.hydration_?.received_;
  const { step, invalidated, before, after, shown, resolved } = moment;

  const misplaced = [...queries_].flatMap(([key, query]) => {
    return received?.has(key) === true || query.entry_[ENTRY].queryHash_ !== key
      ? [`${key} misplaced`]
      : [];
  });

  const keys = world.entries.map((entry) => {
    return entry[ENTRY].queryHash_;
  });

  const unshown = keys.flatMap((key, index) => {
    const dropped = !queries_.has(key);

    const emptied =
      step.kind !== "clear" &&
      before[index]?.data !== undefined &&
      after[index]?.data === undefined;

    return shown[index] === true && (dropped || emptied) ? [`${key} lost while shown`] : [];
  });

  const misjudged = world.entries.flatMap((entry, index) => {
    const inScope =
      invalidated === "all" || (invalidated !== undefined && matchQuery(invalidated, entry));

    const missed = inScope && before[index]?.markable === true && after[index]?.marked !== true;

    const stray =
      invalidated !== undefined && !inScope && after[index]?.marked !== before[index]?.marked;

    return missed || stray ? [`${entry[ENTRY].queryHash_} invalidated wrongly`] : [];
  });

  const stale = after.flatMap(({ data }, index) => {
    return data !== undefined && Math.floor(data / ERA) !== world.era()
      ? [`${keys[index]} from before clear()`]
      : [];
  });

  const refetched = after.flatMap(({ removed, fetching }, index) => {
    return removed && fetching ? [`${keys[index]} fetched while removed`] : [];
  });

  const answered = resolved.flatMap((index) => {
    return after[index]?.data === undefined
      ? [`${keys[index]} has no data after a query resolved`]
      : [];
  });

  const definitions = world.definitions.flatMap((definition) => {
    const listed = client.get(definition).map(([entry]) => {
      return entry[ENTRY].queryHash_;
    });

    const covered = [...queries_.values()].flatMap(({ entry_, settled_ }) => {
      return matchQuery(definition, entry_) && settled_.kind_ === SETTLED_DATA
        ? [entry_[ENTRY].queryHash_]
        : [];
    });

    return listed.join(",") === covered.join(",")
      ? []
      : [`get(definition) gave ${listed.join(",")}`];
  });

  const unmarked =
    step.kind === "invalidate" || step.kind === "setDefinition"
      ? [...(received ?? [])].flatMap(([key, { settled_ }]) => {
          return settled_.isInvalidated_ === true ? [] : [`received ${key} left fresh`];
        })
      : [];

  return [
    ...misplaced,
    ...unshown,
    ...misjudged,
    ...stale,
    ...refetched,
    ...answered,
    ...definitions,
    ...unmarked,
  ];
}

describe("the cache, for any sequence of operations on several entries", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps its invariants after every step", async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (sequence) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        vi.stubGlobal("window", {});
        const world = universe();
        const client = createTestClient({ queries: { onError: () => {} } });

        const shown: (() => void)[][] = world.entries.map(() => {
          return [];
        });

        let written = 0;
        const resolved: EntryIndex[] = [];

        const value = () => {
          written += 1;

          return world.era() * ERA + written;
        };

        const answer = async (entry: EntryIndex) => {
          await client.query(world.entries[entry]);
          resolved.push(entry);
        };

        const handlers: StepHandlers = {
          query: ({ entry }) => {
            answer(entry).catch(() => {});
          },
          settle: ({ call, ok }) => {
            const [pending] = world.calls.splice(call % (world.calls.length || 1), 1);

            if (ok) {
              pending?.call.resolve(pending.era * ERA + 999);
            } else {
              pending?.call.reject(new Error("failed"));
            }
          },
          set: ({ entry }) => {
            client.set(world.entries[entry], value());
          },
          setDefinition: ({ definition }) => {
            const found = world.definitions[definition];

            if (found !== undefined) {
              client.set(found, () => {
                return value();
              });
            }
          },
          invalidate: ({ scope }) => {
            void client.invalidate(world.scopes[scope]);
          },
          observe: ({ entry }) => {
            shown[entry]?.push(observe(client, world.entries[entry]));
          },
          unobserve: ({ entry }) => {
            shown[entry]?.pop()?.();
          },
          hydrate: ({ entry, age }) => {
            const { queryHash_ } = world.entries[entry][ENTRY];
            hydrate(client, [{ key: queryHash_, data: value(), at: Date.now() - age }]);
          },
          remove: ({ entry }) => {
            client.remove(world.entries[entry]);
          },
          refetchStale: () => {
            refetchStale(client[INTERNAL]);
          },
          advance: ({ ms }) => {
            vi.advanceTimersByTime(ms);
          },
          clear: () => {
            world.nextEra();
            client.clear();
          },
        };

        await inOrder(sequence.values(), async (step) => {
          const before = world.entries.map((entry) => {
            return viewOf(client, entry);
          });

          const invalidated =
            step.kind === "invalidate" ? (world.scopes[step.scope] ?? "all") : undefined;

          applyStep(handlers, step.kind, step);
          await flushPromises();

          const after = world.entries.map((entry) => {
            return viewOf(client, entry);
          });

          const isShown = shown.map((unobserves) => {
            return unobserves.length > 0;
          });

          expect(
            violations(client, world, {
              step,
              invalidated,
              before,
              after,
              shown: isShown,
              resolved: resolved.splice(0),
            })
          ).toStrictEqual([]);
        });

        client.clear();
      }),
      {
        numRuns: 400,
        examples: [
          [
            [
              { kind: "set", entry: 0 },
              { kind: "query", entry: 0 },
              { kind: "remove", entry: 0 },
            ],
          ],
        ],
      }
    );
  });
});
