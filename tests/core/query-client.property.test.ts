import { setImmediate as flushPromises } from "node:timers/promises";

import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hydrate } from "../../src/core/hydration.ts";
import { ENTRY, INTERNAL } from "../../src/core/types.ts";
import { defineQueries } from "../../src/index.ts";
import type { QueryClient, QueryEntry } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";

const TIMER_LIMIT = 2 ** 31 - 1;

function controlledFetches() {
  const calls: PromiseWithResolvers<number>[] = [];

  const fn = vi.fn<(id: number) => Promise<number>>(async () => {
    const call = Promise.withResolvers<number>();
    calls.push(call);

    return await call.promise;
  });

  return { fn, calls };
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

type Holder = "definition" | "client" | "received";

function identity(id: number): number {
  return id;
}

const keepers: Record<Holder, (gcTime: number) => () => boolean> = {
  definition: (gcTime) => {
    vi.stubGlobal("window", {});
    const queries = defineQueries("todos", { detail: { fn: identity, gcTime } });
    const client = createTestClient();
    client.set(queries.detail(1), 1);

    return () => {
      return client[INTERNAL].queries_.has(queries.detail(1)[ENTRY].queryHash_);
    };
  },
  client: (gcTime) => {
    vi.stubGlobal("window", undefined);
    const queries = defineQueries("todos", { detail: { fn: identity, gcTime: 60_000 } });
    const client = createTestClient({ queries: { gcTime } });
    client.set(queries.detail(1), 1);

    return () => {
      return client[INTERNAL].queries_.has(queries.detail(1)[ENTRY].queryHash_);
    };
  },
  received: (gcTime) => {
    const client = createTestClient({ queries: { gcTime } });
    hydrate(client, [{ key: "received", data: 1, at: Date.now() }]);

    return () => {
      return client[INTERNAL].hooks_.hydration_?.received_.has("received") ?? false;
    };
  },
};

describe("gcTime, for any value", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps unread data for max(gcTime, 1 second), capped at the timer limit, then drops it, with NaN as 0", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: 0, max: 5000 }),
          fc.integer({ min: TIMER_LIMIT - 5, max: TIMER_LIMIT + 5 }),
          fc.maxSafeNat(),
          fc.constant(Infinity),
          fc.constant(Number.NaN)
        ),
        fc.constantFrom<Holder>("definition", "client", "received"),
        (gcTime, holder) => {
          vi.useFakeTimers();
          const kept = keepers[holder](gcTime);
          const delay = Math.min(Math.max(Number.isNaN(gcTime) ? 0 : gcTime, 1000), TIMER_LIMIT);

          vi.advanceTimersByTime(delay - 1);
          expect(kept()).toBeTruthy();
          vi.advanceTimersByTime(1);
          expect(kept()).toBe(gcTime === Infinity);
          vi.useRealTimers();
          vi.unstubAllGlobals();
        }
      )
    );
  });
});

type Step =
  | { readonly kind: "set"; readonly value: number }
  | { readonly kind: "invalidate" }
  | { readonly kind: "resolve"; readonly value: number }
  | { readonly kind: "resolveReplaced"; readonly value: number }
  | { readonly kind: "reject" }
  | { readonly kind: "advance"; readonly ms: number }
  | { readonly kind: "query"; readonly staleTime: number | undefined }
  | { readonly kind: "observe" }
  | { readonly kind: "unobserve" };

const steps: fc.Arbitrary<Step[]> = fc.array(
  fc.oneof(
    fc.record({ kind: fc.constant("set"), value: fc.integer() }),
    fc.record({ kind: fc.constant("invalidate") }),
    fc.record({ kind: fc.constant("resolve"), value: fc.integer() }),
    fc.record({ kind: fc.constant("resolveReplaced"), value: fc.integer() }),
    fc.record({ kind: fc.constant("reject") }),
    fc.record({
      kind: fc.constant("advance"),
      ms: fc.oneof(
        fc.constantFrom(1, 999, 1000, 59_999, 60_000),
        fc.integer({ min: 0, max: 120_000 })
      ),
    }),
    fc.record({
      kind: fc.constant("query"),
      staleTime: fc.constantFrom(undefined, 0, 1000, 60_000, Infinity),
    }),
    fc.record({ kind: fc.constant("observe") }),
    fc.record({ kind: fc.constant("unobserve") })
  ),
  { maxLength: 30, size: "medium" }
);

type Result = { readonly value: number } | { readonly error: unknown };

interface Waiter {
  expected: Result | undefined;
  readonly state: { settled: boolean };
  readonly result: Promise<Result>;
}

async function resultOf(promise: Promise<number>): Promise<Result> {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
}

function watch(promise: Promise<number>, expected: Result | undefined): Waiter {
  const state = { settled: false };

  const result = (async () => {
    const outcome = await resultOf(promise);
    state.settled = true;

    return outcome;
  })();

  return { expected, state, result };
}

interface Model {
  data: number | undefined;
  at: number;
  invalidated: boolean;
  running: boolean;
}

function modelledClient() {
  const { fn, calls } = controlledFetches();
  const queries = defineQueries("todos", { detail: fn });
  const client = createTestClient();
  const entry = queries.detail(1);
  const unobserves: (() => void)[] = [];
  const waiters: Waiter[] = [];
  const model: Model = { data: undefined, at: 0, invalidated: false, running: false };

  const settleWaiters = (result: Result) => {
    for (const waiter of waiters) {
      waiter.expected ??= result;
    }
  };

  const write = (value: number) => {
    settleWaiters({ value });
    Object.assign(model, { data: value, at: Date.now(), invalidated: false, running: false });
  };

  const isFresh = (staleTime: number) => {
    return model.data !== undefined && !model.invalidated && Date.now() - model.at < staleTime;
  };

  const run = {
    set: (value: number) => {
      client.set(entry, value);
      write(value);

      return 0;
    },
    invalidate: () => {
      void client.invalidate(entry);
      const starts = unobserves.length > 0 || model.running ? 1 : 0;
      model.invalidated ||= model.data !== undefined;
      model.running ||= starts === 1;

      return starts;
    },
    resolve: async (value: number) => {
      if (model.running) {
        calls.at(-1)?.resolve(value);
        await flushPromises();
        write(value);
      }

      return 0;
    },
    resolveReplaced: (value: number) => {
      calls.at(model.running ? -2 : -1)?.resolve(value);

      return 0;
    },
    reject: async () => {
      if (model.running) {
        const error = new Error(`fetch ${calls.length} failed`);
        calls.at(-1)?.reject(error);
        await flushPromises();
        settleWaiters({ error });
        model.running = false;
      }

      return 0;
    },
    query: (staleTime: number | undefined) => {
      const fresh = isFresh(staleTime ?? 0);
      const expected = fresh ? { value: model.data ?? 0 } : undefined;
      waiters.push(
        watch(client.query(staleTime === undefined ? entry : { ...entry, staleTime }), expected)
      );
      const starts = fresh || model.running ? 0 : 1;
      model.running ||= !fresh;

      return starts;
    },
    observe: () => {
      unobserves.push(observe(client, entry));

      return 0;
    },
    unobserve: () => {
      unobserves.pop()?.();

      return 0;
    },
  };

  const apply = async (step: Step) => {
    switch (step.kind) {
      case "set":
      case "resolveReplaced": {
        return run[step.kind](step.value);
      }

      case "resolve": {
        return await run.resolve(step.value);
      }

      case "reject": {
        return await run.reject();
      }

      case "query": {
        return run.query(step.staleTime);
      }

      case "advance": {
        vi.setSystemTime(Date.now() + step.ms);

        return 0;
      }

      case "invalidate":
      case "observe":
      case "unobserve": {
        return run[step.kind]();
      }

      default: {
        return 0;
      }
    }
  };

  const finish = () => {
    if (model.running) {
      calls.at(-1)?.resolve(0);
      settleWaiters({ value: 0 });
    }
  };

  return { fn, client, entry, model, waiters, apply, finish };
}

describe("client.query and invalidate, for any sequence of operations", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keep invalidated data stale until new data comes, and answer fresh data without waiting", async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (sequence) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const { fn, client, entry, model, waiters, apply, finish } = modelledClient();

        await inOrder(sequence.values(), async (step) => {
          const before = fn.mock.calls.length;
          const starts = await apply(step);
          await flushPromises();

          expect(fn.mock.calls.length - before).toBe(starts);
          expect(client.get(entry)).toBe(model.data);
          expect(
            waiters.map(({ state, expected }) => {
              return state.settled === (expected !== undefined);
            })
          ).not.toContain(false);
        });

        finish();
        await expect(
          Promise.all(
            waiters.map(async ({ result }) => {
              return await result;
            })
          )
        ).resolves.toStrictEqual(
          waiters.map(({ expected }) => {
            return expected;
          })
        );
        client.clear();
        vi.useRealTimers();
      }),
      { numRuns: 200 }
    );
  });
});

const reactions = {
  nothing: () => {},
  query: (client: QueryClient, entry: QueryEntry) => {
    client.query(entry).catch(() => {});
  },
  invalidateShown: (client: QueryClient, entry: QueryEntry) => {
    observe(client, entry);
    void client.invalidate(entry);
  },
  fetch: (client: QueryClient, entry: QueryEntry) => {
    client[INTERNAL].fetch_(entry);
  },
};

describe("client.query when fn fails, whatever queries.onError does", () => {
  it("rejects with what fn threw, even when onError starts another fetch of the entry", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.anything(),
        fc.boolean(),
        fc.constantFrom<keyof typeof reactions>("nothing", "query", "invalidateShown", "fetch"),
        async (thrown, hasData, reaction) => {
          const { fn, calls } = controlledFetches();
          const queries = defineQueries("todos", { detail: fn });
          const entry = queries.detail(1);

          const client = createTestClient({
            queries: {
              onError: () => {
                reactions[reaction](client, entry);
              },
            },
          });

          if (hasData) {
            client.set(entry, 0);
            await client.invalidate(entry);
          }

          const queried = client.query(entry);
          calls.at(-1)?.reject(thrown);

          await expect(queried).rejects.toBe(thrown);
          calls.at(-1)?.resolve(1);
          client.clear();
        }
      )
    );
  });
});

describe("a fetch that invalidate replaces, for any number of replacements", () => {
  it("settles its waiters with the result of the last fetch, whenever the old ones end", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }),
        fc.integer(),
        async (oldEndsFirst, last) => {
          const { fn, calls } = controlledFetches();
          const queries = defineQueries("todos", { detail: fn });
          const client = createTestClient();
          const entry = queries.detail(1);
          const unobserve = observe(client, entry);

          const first = watch(
            client[INTERNAL].fetch_(entry).promise_.then(() => {
              return last;
            }),
            undefined
          );

          const queried = [client.query(entry)];

          await inOrder(oldEndsFirst.values(), async (endsFirst) => {
            if (endsFirst) {
              calls.at(-1)?.resolve(-1);
            }

            void client.invalidate(entry);
            queried.push(client.query(entry));
            await flushPromises();
            expect(first.state.settled).toBeFalsy();
          });

          for (const call of calls.slice(0, -1)) {
            call.resolve(-2);
          }

          await flushPromises();
          expect(first.state.settled).toBeFalsy();
          calls.at(-1)?.resolve(last);

          await expect(Promise.all(queried)).resolves.toStrictEqual(
            queried.map(() => {
              return last;
            })
          );
          expect(first.state.settled).toBeTruthy();
          expect(client.get(entry)).toBe(last);
          unobserve();
        }
      )
    );
  });
});
