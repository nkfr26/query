import { setTimeout as sleep } from "node:timers/promises";

import * as fc from "fast-check";
import { Profiler, StrictMode, Suspense, useLayoutEffect, useState, useTransition } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  defineQueries,
  QueryProvider,
  useIsFetching,
  useQueries,
  useQuery,
  useQueryClient,
} from "../../src/index.ts";
import type { QueryClient, QueryEntry } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";
import { mount, unmountAll } from "../support/mount.tsx";

function controlledQueries() {
  const calls: PromiseWithResolvers<string>[] = [];

  const fn = vi.fn<(id: number) => Promise<string>>(async () => {
    const call = Promise.withResolvers<string>();
    calls.push(call);

    return await call.promise;
  });

  return { calls, letters: defineQueries("letters", { letter: fn }) };
}

type Step =
  | { readonly kind: "resolve"; readonly letter: string }
  | { readonly kind: "invalidate" }
  | { readonly kind: "set"; readonly letter: string }
  | { readonly kind: "render" };

const letter = fc.constantFrom("B", "C", "D", "E", "F");

const steps: fc.Arbitrary<Step[]> = fc.array(
  fc.oneof(
    fc.record({ kind: fc.constant("resolve"), letter }),
    fc.record({ kind: fc.constant("invalidate") }),
    fc.record({ kind: fc.constant("set"), letter }),
    fc.record({ kind: fc.constant("render") })
  ),
  { minLength: 1, maxLength: 12 }
);

interface Commit {
  readonly shown: string;
  readonly read: string | undefined;
}

// React can commit a render later than it ran, as when it throttles revealing a Suspense boundary,
// so Status reads the cache in its render. React Compiler would reuse a client.get from an earlier
// render, even inside a hook.
function useCacheInRender(entry: Parameters<typeof useQuery<string>>[0]): string | undefined {
  "use no memo";

  return useQueryClient().get(entry);
}

// renders is a prop, so that a parent render reaches Status also when React Compiler memoizes it
function Status({
  entry,
  renders,
  onCommit,
}: {
  readonly entry: Parameters<typeof useQuery<string>>[0];
  readonly renders: number;
  readonly onCommit: (read: string | undefined) => void;
}) {
  const { data } = useQuery(entry);
  const isFetching = useIsFetching(entry);
  const read = useCacheInRender(entry);

  useLayoutEffect(() => {
    onCommit(read);
  });

  return (
    <p title={isFetching ? "fetching" : "idle"} data-renders={renders}>
      {data}
    </p>
  );
}

function Screen({
  entry,
  action,
  onStatusRender,
}: {
  readonly entry: Parameters<typeof useQuery<string>>[0];
  readonly action: Promise<undefined>;
  readonly onStatusRender: (read: string | undefined) => void;
}) {
  const [, startUpload] = useTransition();
  const [renders, setRenders] = useState(0);

  return (
    <>
      <Suspense fallback={<p>loading</p>}>
        <Status entry={entry} renders={renders} onCommit={onStatusRender} />
      </Suspense>
      <button
        type="button"
        onClick={() => {
          startUpload(async () => {
            await action;
          });
        }}
      >
        upload
      </button>
      <button
        type="button"
        onClick={() => {
          setRenders(renders + 1);
        }}
      >
        {`render ${renders}`}
      </button>
    </>
  );
}

function render(client: QueryClient, entry: Parameters<typeof useQuery<string>>[0]) {
  const commits: Commit[] = [];
  const action = Promise.withResolvers<undefined>();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  const shown = () => {
    return [...container.querySelectorAll("p")].find((element) => {
      return element.style.display !== "none";
    });
  };

  root.render(
    <StrictMode>
      <QueryProvider client={client}>
        <Profiler
          id="commits"
          onRender={() => {
            commits.push({ shown: shown()?.textContent ?? "", read: undefined });
          }}
        >
          <Screen
            entry={entry}
            action={action.promise}
            onStatusRender={(read) => {
              const element = shown();

              commits.push({
                shown: element?.textContent ?? "",
                read: element?.hasAttribute("title") === true ? read : undefined,
              });
            }}
          />
        </Profiler>
      </QueryProvider>
    </StrictMode>
  );

  const click = (index: number) => {
    container.querySelectorAll("button")[index]?.click();
  };

  return {
    commits,
    upload: () => {
      click(0);
    },
    rerender: () => {
      click(1);
    },
    endAction: () => {
      action.resolve(undefined);
    },
    unmount: () => {
      root.unmount();
      container.remove();
    },
  };
}

describe("a component whose data clear() removed during an Action, for any later changes", () => {
  it("shows the cache it read in every render during the Action, and the newest cache after it", async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (sequence) => {
        const { calls, letters } = controlledQueries();
        const client = createTestClient();
        const entry = letters.letter(1);
        client.set(entry, "A");
        const screen = render(client, entry);

        try {
          await vi.waitFor(() => {
            expect(screen.commits.at(-1)?.shown).toBe("A");
          });
          screen.upload();
          await sleep(20);
          client.clear();
          await sleep(20);
          const cleared = screen.commits.length;

          await inOrder(sequence.values(), async (step) => {
            if (step.kind === "resolve") {
              calls.at(-1)?.resolve(step.letter);
            } else if (step.kind === "invalidate") {
              void client.invalidate(entry);
            } else if (step.kind === "set") {
              client.set(entry, step.letter);
            } else {
              screen.rerender();
            }

            await sleep(20);
          });

          expect(
            screen.commits.slice(cleared).filter(({ shown, read }) => {
              return read !== undefined && shown !== read;
            })
          ).toStrictEqual([]);

          screen.endAction();

          await vi.waitFor(() => {
            expect(screen.commits.at(-1)?.shown).toBe(client.get(entry) ?? "loading");
          });
        } finally {
          // a running Action delays every transition, including those of the next run
          screen.endAction();
          screen.unmount();

          for (const call of calls) {
            call.resolve("Z");
          }
        }
      }),
      {
        numRuns: 8,
        examples: [
          [
            [
              { kind: "resolve", letter: "B" },
              { kind: "invalidate" },
              { kind: "resolve", letter: "D" },
            ],
          ],
        ],
      }
    );
  }, 180_000);
});

function WrittenItems({ entries }: { readonly entries: readonly QueryEntry<string, number>[] }) {
  const results = useQueries(entries);

  return (
    <p>
      {results
        .map((result) => {
          return result.data;
        })
        .join(",")}
    </p>
  );
}

function indexes(size: number): number[] {
  return Array.from({ length: size }, (_, index) => {
    return index;
  });
}

const writesBefore = fc.integer({ min: 2, max: 4 }).chain((size) => {
  return fc.record({
    seeded: fc.subarray(indexes(size)),
    writes: fc.tuple(
      ...indexes(size).map((index) => {
        return fc.subarray(indexes(index));
      })
    ),
  });
});

describe("useQueries, for any fn that writes earlier entries before its first await", () => {
  it("asks fn only for the entries without data, and shows what the fns wrote", async () => {
    await fc.assert(
      fc.asyncProperty(writesBefore, async ({ seeded, writes }) => {
        const calls: { readonly id: number; readonly call: PromiseWithResolvers<string> }[] = [];

        const items = defineQueries("written", {
          item: async (id: number, { client: own }) => {
            for (const earlier of writes[id] ?? []) {
              own.set(items.item(earlier), `w${id}`);
            }

            const call = Promise.withResolvers<string>();
            calls.push({ id, call });

            return await call.promise;
          },
        });

        const client = createTestClient();

        const entries = writes.map((_, id) => {
          return items.item(id);
        });

        for (const id of seeded) {
          client.set(items.item(id), `s${id}`);
        }

        const asked = writes.map((_, id) => {
          return seeded.includes(id) ? 0 : 1;
        });

        const expectedCalls = writes.length - seeded.length;

        const shown = writes
          .map((_, id) => {
            const writer = writes.findLastIndex((written, writerId) => {
              return !seeded.includes(writerId) && written.includes(id);
            });

            if (writer !== -1) {
              return `w${writer}`;
            }

            return seeded.includes(id) ? `s${id}` : `f${id}`;
          })
          .join(",");

        const container = mount(
          <QueryProvider client={client}>
            <Suspense fallback={<p>loading</p>}>
              <WrittenItems entries={entries} />
            </Suspense>
          </QueryProvider>
        );

        await vi.waitFor(
          () => {
            expect(calls).toHaveLength(expectedCalls);
          },
          { interval: 5 }
        );

        for (const { id, call } of calls) {
          call.resolve(`f${id}`);
        }

        await vi.waitFor(
          () => {
            expect(container.querySelector("p")?.textContent).toBe(shown);
          },
          { interval: 5 }
        );

        expect(
          writes.map((_, id) => {
            return calls.filter((call) => {
              return call.id === id;
            }).length;
          })
        ).toStrictEqual(asked);

        unmountAll();
        client.clear();
      }),
      {
        numRuns: 10,
        examples: [
          [{ seeded: [], writes: [[], [0]] }],
          [{ seeded: [0], writes: [[], [], [0, 1]] }],
        ],
      }
    );
  }, 180_000);
});
