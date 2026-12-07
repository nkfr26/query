import { setImmediate as flushPromises } from "node:timers/promises";

import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hydrate } from "../../src/core/hydration.ts";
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
  const entries: QueryEntry<number, number>[] = [a.one(1), a.one(2), a.two(1), b.one(1)];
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

type Step =
  | { readonly kind: "query"; readonly entry: number }
  | { readonly kind: "settle"; readonly call: number; readonly ok: boolean }
  | { readonly kind: "set"; readonly entry: number }
  | { readonly kind: "setDefinition"; readonly definition: number }
  | { readonly kind: "invalidate"; readonly scope: number }
  | { readonly kind: "observe"; readonly entry: number }
  | { readonly kind: "unobserve"; readonly entry: number }
  | { readonly kind: "hydrate"; readonly entry: number; readonly age: number }
  | { readonly kind: "remove"; readonly entry: number }
  | { readonly kind: "refetchStale" }
  | { readonly kind: "advance"; readonly ms: number }
  | { readonly kind: "clear" };

const entryIndex = fc.nat({ max: 3 });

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
  const query = client[INTERNAL].queries.get(entry[ENTRY].key);

  if (query === undefined) {
    return absent;
  }

  const { settled, invalidated, fetch } = query;

  if (settled.kind !== "data") {
    return { ...absent, marked: invalidated, fetching: fetch !== null };
  }

  return {
    // SAFETY: every value this test writes to the cache is a number.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    data: settled.data as number,
    marked: invalidated || settled.invalidated === true,
    markable: settled.removed !== true,
    removed: settled.removed === true,
    fetching: fetch !== null,
  };
}

function observe(client: QueryClient, entry: QueryEntry): () => void {
  return client[INTERNAL].observe(entry, {
    deliver: () => {},
    receive: () => {},
    staleTime: () => {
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
}

function violations(client: QueryClient, world: World, moment: Moment): string[] {
  const { queries, received } = client[INTERNAL];
  const { step, invalidated, before, after, shown } = moment;

  const misplaced = [...queries].flatMap(([key, query]) => {
    return received.has(key) || query.entry[ENTRY].key !== key ? [`${key} misplaced`] : [];
  });

  const keys = world.entries.map((entry) => {
    return entry[ENTRY].key;
  });

  const unshown = keys.flatMap((key, index) => {
    const dropped = !queries.has(key);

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

    return missed || stray ? [`${entry[ENTRY].key} invalidated wrongly`] : [];
  });

  const stale = after.flatMap(({ data }, index) => {
    return data !== undefined && Math.floor(data / ERA) !== world.era()
      ? [`${keys[index]} from before clear()`]
      : [];
  });

  const refetched = after.flatMap(({ removed, fetching }, index) => {
    return removed && fetching ? [`${keys[index]} fetched while removed`] : [];
  });

  const definitions = world.definitions.flatMap((definition) => {
    const listed = client.get(definition).map(([entry]) => {
      return entry[ENTRY].key;
    });

    const covered = [...queries.values()].flatMap(({ entry, settled }) => {
      return matchQuery(definition, entry) && settled.kind === "data" ? [entry[ENTRY].key] : [];
    });

    return listed.join(",") === covered.join(",")
      ? []
      : [`get(definition) gave ${listed.join(",")}`];
  });

  const unmarked =
    step.kind === "invalidate" || step.kind === "setDefinition"
      ? [...received].flatMap(([key, { settled }]) => {
          return settled.invalidated === true ? [] : [`received ${key} left fresh`];
        })
      : [];

  return [
    ...misplaced,
    ...unshown,
    ...misjudged,
    ...stale,
    ...refetched,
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

        const value = () => {
          written += 1;

          return world.era() * ERA + written;
        };

        const run = {
          query: (entry: QueryEntry<number, number>) => {
            client.query(entry).catch(() => {});
          },
          settle: (call: number, ok: boolean) => {
            const [pending] = world.calls.splice(call % (world.calls.length || 1), 1);

            if (ok) {
              pending?.call.resolve(pending.era * ERA + 999);
            } else {
              pending?.call.reject(new Error("failed"));
            }
          },
          setDefinition: (index: number) => {
            const definition = world.definitions[index];

            if (definition !== undefined) {
              client.set(definition, () => {
                return value();
              });
            }
          },
          hydrate: (entry: QueryEntry<number, number>, age: number) => {
            hydrate(client, [{ key: entry[ENTRY].key, data: value(), at: Date.now() - age }]);
          },
          invalidate: (index: number) => {
            const scope = world.scopes[index];
            void client.invalidate(scope);

            return scope ?? "all";
          },
          clear: () => {
            world.nextEra();
            client.clear();
          },
        };

        const apply = (step: Step): QueryScope | "all" | undefined => {
          if (step.kind === "invalidate") {
            return run.invalidate(step.scope);
          }

          const entry = world.entries["entry" in step ? step.entry : 0];

          if (entry === undefined) {
            return undefined;
          }

          switch (step.kind) {
            case "query": {
              run.query(entry);
              break;
            }

            case "settle": {
              run.settle(step.call, step.ok);
              break;
            }

            case "set": {
              client.set(entry, value());
              break;
            }

            case "setDefinition": {
              run.setDefinition(step.definition);
              break;
            }

            case "observe": {
              shown[step.entry]?.push(observe(client, entry));
              break;
            }

            case "unobserve": {
              shown[step.entry]?.pop()?.();
              break;
            }

            case "hydrate": {
              run.hydrate(entry, step.age);
              break;
            }

            case "remove": {
              client.remove(entry);
              break;
            }

            case "refetchStale": {
              client[INTERNAL].refetchStale();
              break;
            }

            case "advance": {
              vi.advanceTimersByTime(step.ms);
              break;
            }

            case "clear": {
              run.clear();
              break;
            }

            default: {
              break;
            }
          }

          return undefined;
        };

        await inOrder(sequence.values(), async (step) => {
          const before = world.entries.map((entry) => {
            return viewOf(client, entry);
          });

          const invalidated = apply(step);
          await flushPromises();

          const after = world.entries.map((entry) => {
            return viewOf(client, entry);
          });

          const isShown = shown.map((unobserves) => {
            return unobserves.length > 0;
          });

          expect(
            violations(client, world, { step, invalidated, before, after, shown: isShown })
          ).toStrictEqual([]);
        });

        client.clear();
      }),
      { numRuns: 400 }
    );
  });
});
