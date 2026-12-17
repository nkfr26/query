import { setTimeout as sleep } from "node:timers/promises";

import * as fc from "fast-check";
import { Suspense, useActionState, useLayoutEffect, useState, useTransition } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vite-plus/test";

import {
  defineMutation,
  defineQueries,
  QueryProvider,
  useMutation,
  useQuery,
} from "../../src/index.ts";
import type { QueryClient, QueryEntry } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

interface Item {
  readonly id: number;
  readonly value: number;
}

interface Handle {
  current: ((payload: { readonly optimistic: Optimistic }) => void) | undefined;
}

interface Burner {
  current: ((count: number) => void) | undefined;
}

type Optimistic = (context: { readonly set: QueryClient["set"] }) => void;

function defineBump(sent: Promise<null>) {
  return defineMutation(async () => {
    return await sent;
  });
}

type Bump = ReturnType<typeof defineBump>;

function ItemView({
  entry,
  onCommit,
}: {
  readonly entry: QueryEntry<Item>;
  readonly onCommit: (shown: string) => void;
}) {
  const { data, confirmed } = useQuery(entry);

  useLayoutEffect(() => {
    onCommit(`data=${String(data.value)} confirmed=${String(confirmed.value)}`);
  });

  return null;
}

function BumpButton({
  bump,
  optimistic,
  inTransition,
}: {
  readonly bump: Bump;
  readonly optimistic: Optimistic;
  readonly inTransition: boolean;
}) {
  const { mutate } = useMutation(bump);
  const [, startTransition] = useTransition();

  return (
    <button
      type="button"
      onClick={() => {
        if (inTransition) {
          startTransition(async () => {
            await mutate({ optimistic });
          });
        } else {
          void mutate({ optimistic });
        }
      }}
    >
      bump
    </button>
  );
}

describe("a component waiting in its fallback when a mutation predicts its entry, for any mutation that fails before the data arrives", () => {
  it("commits once, with the data it fetched and no prediction", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.constantFrom(1, 2),
        fc.constantFrom(10, 12),
        async (inTransition, target, answered) => {
          const calls: PromiseWithResolvers<Item>[] = [];

          const items = defineQueries("items", {
            item: async (_id: number) => {
              const call = Promise.withResolvers<Item>();
              calls.push(call);

              return await call.promise;
            },
          });

          const sent = Promise.withResolvers<null>();

          const bump = defineBump(sent.promise);

          const optimistic: Optimistic = ({ set }) => {
            set(items.item, (old, { input }) => {
              return input === target ? { ...old, value: old.value + 1 } : old;
            });
          };

          const client = createTestClient();
          const entry = items.item(1);
          client.set(entry, { id: 1, value: 10 });
          const commits: string[] = [];
          const container = document.createElement("div");
          document.body.append(container);
          const root = createRoot(container);

          root.render(
            <QueryProvider client={client}>
              <BumpButton bump={bump} optimistic={optimistic} inTransition={inTransition} />
              <Suspense fallback={null}>
                <ItemView
                  entry={entry}
                  onCommit={(shown) => {
                    commits.push(shown);
                  }}
                />
              </Suspense>
            </QueryProvider>
          );

          try {
            await sleep(20);
            client.clear();
            await sleep(20);
            container.querySelector("button")?.click();
            await sleep(20);
            sent.reject(new Error("rejected"));
            await sleep(20);
            const failed = commits.length;
            calls.at(-1)?.resolve({ id: 1, value: answered });
            await sleep(20);

            expect(commits.slice(failed)).toStrictEqual([
              `data=${String(answered)} confirmed=${String(answered)}`,
            ]);
          } finally {
            root.unmount();
            container.remove();

            for (const call of calls) {
              call.resolve({ id: 1, value: 0 });
            }
          }
        }
      ),
      { numRuns: 8, examples: [[true, 2, 10]] }
    );
  }, 60_000);
});

describe("a component waiting in its fallback when a mutation predicts its entry, for any mutation that fails after the data arrives", () => {
  it("ends with the data it fetched and no prediction", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.constantFrom(1, 2),
        fc.constantFrom(10, 12),
        async (inTransition, target, answered) => {
          const calls: PromiseWithResolvers<Item>[] = [];

          const items = defineQueries("items", {
            item: async (_id: number) => {
              const call = Promise.withResolvers<Item>();
              calls.push(call);

              return await call.promise;
            },
          });

          const sent = Promise.withResolvers<null>();

          const bump = defineBump(sent.promise);

          const optimistic: Optimistic = ({ set }) => {
            set(items.item, (old, { input }) => {
              return input === target ? { ...old, value: old.value + 1 } : old;
            });
          };

          const client = createTestClient();
          const entry = items.item(1);
          client.set(entry, { id: 1, value: 10 });
          const commits: string[] = [];
          const container = document.createElement("div");
          document.body.append(container);
          const root = createRoot(container);

          root.render(
            <QueryProvider client={client}>
              <BumpButton bump={bump} optimistic={optimistic} inTransition={inTransition} />
              <Suspense fallback={null}>
                <ItemView
                  entry={entry}
                  onCommit={(shown) => {
                    commits.push(shown);
                  }}
                />
              </Suspense>
            </QueryProvider>
          );

          try {
            await sleep(20);
            client.clear();
            await sleep(20);
            container.querySelector("button")?.click();
            await sleep(20);
            calls.at(-1)?.resolve({ id: 1, value: answered });
            await sleep(20);
            sent.reject(new Error("rejected"));
            await sleep(20);

            expect(commits.at(-1)).toBe(`data=${String(answered)} confirmed=${String(answered)}`);
          } finally {
            root.unmount();
            container.remove();

            for (const call of calls) {
              call.resolve({ id: 1, value: 0 });
            }
          }
        }
      ),
      { numRuns: 8, examples: [[false, 1, 10]] }
    );
  }, 60_000);
});

function defineSave(calls: PromiseWithResolvers<Item>[], entry: QueryEntry<Item>) {
  return defineMutation({
    fn: async () => {
      const call = Promise.withResolvers<Item>();
      calls.push(call);

      return await call.promise;
    },
    updates: ({ data, set }) => {
      set(entry, data);
    },
  });
}

function SaveQueue({
  save,
  handleRef,
}: {
  readonly save: ReturnType<typeof defineSave>;
  readonly handleRef: Handle;
}) {
  const { action } = useMutation(save);
  const [, dispatch] = useActionState(action, null);
  const [, startTransition] = useTransition();

  useLayoutEffect(() => {
    handleRef.current = (payload) => {
      startTransition(() => {
        dispatch(payload);
      });
    };
  });

  return null;
}

function LaneBurner({ burnerRef }: { readonly burnerRef: Burner }) {
  const [, setCount] = useState(0);
  const [, startTransition] = useTransition();

  useLayoutEffect(() => {
    burnerRef.current = (count) => {
      startTransition(() => {
        setCount(count);
      });
    };
  });

  return null;
}

async function burnLanes(burnerRef: Burner, count: number): Promise<void> {
  if (count > 0) {
    burnerRef.current?.(count);
    await sleep(5);
    await burnLanes(burnerRef, count - 1);
  }
}

async function runQueue(burned: number): Promise<string[]> {
  const items = defineQueries("items", {
    item: async (id: number) => {
      return await Promise.resolve({ id, value: 0 });
    },
  });

  const entry = items.item(1);
  const calls: PromiseWithResolvers<Item>[] = [];
  const save = defineSave(calls, entry);
  const client = createTestClient();
  client.set(entry, { id: 1, value: 10 });
  const commits: string[] = [];
  const handleRef: Handle = { current: undefined };
  const burnerRef: Burner = { current: undefined };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  root.render(
    <QueryProvider client={client}>
      <LaneBurner burnerRef={burnerRef} />
      <SaveQueue save={save} handleRef={handleRef} />
      <ItemView
        entry={entry}
        onCommit={(shown) => {
          commits.push(shown);
        }}
      />
    </QueryProvider>
  );

  try {
    await sleep(20);
    await burnLanes(burnerRef, burned);
    handleRef.current?.({
      optimistic: ({ set }) => {
        set(entry, (old) => {
          return { ...old, value: old.value + 1 };
        });
      },
    });
    await sleep(20);
    handleRef.current?.({
      optimistic: ({ set }) => {
        set(entry, { id: 1, value: 1001 });
      },
    });
    await sleep(20);
    calls[0]?.reject(new Error("rejected"));
    await sleep(20);
    const started = commits.length;
    calls[1]?.resolve({ id: 1, value: 15 });
    await sleep(30);

    return commits.slice(started);
  } finally {
    root.unmount();
    container.remove();

    for (const call of calls) {
      call.resolve({ id: 1, value: 0 });
    }
  }
}

async function runQueues(burned: number, runs: number): Promise<string[][]> {
  if (runs === 0) {
    return [];
  }

  const commits = await runQueue(burned);

  return [commits, ...(await runQueues(burned, runs - 1))];
}

// React gives each Action the next transition lane when it runs, wraps around after the last of
// ten, and renders the lowest lane first, so the second Action renders first only when the lanes
// wrap between them. A run takes the lanes it burns and one for each Action, and when that count
// shares no factor with ten, ten runs start the first Action on every lane.
const TRANSITION_LANES = 10;

describe("a component predicted by two actions queued in useActionState, for any lanes React gives them, when the first fails and the second writes its response", () => {
  it("commits the response once, and never the failed prediction", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(1, 5, 7, 9), async (burned) => {
        await expect(runQueues(burned, TRANSITION_LANES)).resolves.toStrictEqual(
          Array.from({ length: TRANSITION_LANES }, () => {
            return ["data=15 confirmed=15"];
          })
        );
      }),
      { numRuns: 4, examples: [[1], [5], [7], [9]] }
    );
  }, 120_000);
});
