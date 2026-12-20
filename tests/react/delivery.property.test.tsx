import { setTimeout as sleep } from "node:timers/promises";

import * as fc from "fast-check";
import {
  memo,
  Profiler,
  StrictMode,
  Suspense,
  useLayoutEffect,
  useState,
  useTransition,
} from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { isFetching as isClientFetching } from "../../src/core/fetching.ts";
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

type FetchingStep =
  | { readonly kind: "invalidate" }
  | { readonly kind: "resolve" }
  | { readonly kind: "clear" }
  | { readonly kind: "set" };

const fetchingSteps: fc.Arbitrary<FetchingStep[]> = fc.array(
  fc.constantFrom<FetchingStep>(
    { kind: "invalidate" },
    { kind: "resolve" },
    { kind: "clear" },
    { kind: "set" }
  ),
  { minLength: 1, maxLength: 8 }
);

function Letter({ entry }: { readonly entry: QueryEntry<string, number> }) {
  const { data } = useQuery(entry);

  return <span>{data}</span>;
}

function FetchingStatusView({
  scope,
  onCommit,
}: {
  readonly scope: QueryEntry<string, number>;
  readonly onCommit: (fetching: boolean) => void;
}) {
  const fetching = useIsFetching(scope);

  useLayoutEffect(() => {
    onCommit(fetching);
  });

  return <p>{fetching ? "fetching" : "idle"}</p>;
}

const FetchingStatus = memo(FetchingStatusView);

function FetchingScreen({
  first,
  second,
  action,
  onCommit,
}: {
  readonly first: QueryEntry<string, number>;
  readonly second: QueryEntry<string, number>;
  readonly action: Promise<undefined>;
  readonly onCommit: (fetching: boolean) => void;
}) {
  const [, startUpload] = useTransition();
  const [switched, setSwitched] = useState(false);

  return (
    <>
      <Suspense fallback={<span>loading</span>}>
        <Letter entry={second} />
      </Suspense>
      <FetchingStatus scope={switched ? second : first} onCommit={onCommit} />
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
          setSwitched(true);
        }}
      >
        switch
      </button>
    </>
  );
}

describe("useIsFetching switched to another scope while an Action holds a change of the first, for any later fetches", () => {
  it("commits only when the boolean it shows changes, and shows the newest state after the Action", async () => {
    await fc.assert(
      fc.asyncProperty(fetchingSteps, async (sequence) => {
        const { calls, letters } = controlledQueries();
        const client = createTestClient();
        const first = letters.letter(1);
        const second = letters.letter(2);
        client.set(second, "S");
        const commits: boolean[] = [];
        const action = Promise.withResolvers<undefined>();

        const container = mount(
          <QueryProvider client={client}>
            <FetchingScreen
              first={first}
              second={second}
              action={action.promise}
              onCommit={(fetching) => {
                commits.push(fetching);
              }}
            />
          </QueryProvider>
        );

        const click = (index: number) => {
          container.querySelectorAll("button")[index]?.click();
        };

        try {
          await vi.waitFor(() => {
            expect(container.querySelector("p")?.textContent).toBe("idle");
          });
          click(0);
          await sleep(20);
          void Promise.allSettled([client.query(first)]);
          await sleep(20);
          calls.at(-1)?.resolve("A");
          await sleep(20);
          const switched = commits.length;
          click(1);
          await sleep(20);
          let fetching = false;

          await inOrder(sequence.values(), async (step) => {
            if (step.kind === "invalidate") {
              void client.invalidate(second);
              fetching = true;
            } else if (step.kind === "resolve") {
              calls.at(-1)?.resolve("B");
              fetching = false;
            } else if (step.kind === "clear") {
              client.clear();
              fetching = true;
            } else {
              client.set(second, "C");
              fetching = false;
            }

            await sleep(20);
          });

          expect(
            commits.slice(switched).filter((shown, index, all) => {
              return index > 0 && shown === all[index - 1];
            })
          ).toStrictEqual([]);

          action.resolve(undefined);

          await vi.waitFor(() => {
            expect(container.querySelector("p")?.textContent).toBe(fetching ? "fetching" : "idle");
          });
        } finally {
          action.resolve(undefined);
          unmountAll();

          for (const call of calls) {
            call.resolve("Z");
          }
        }
      }),
      { numRuns: 8, examples: [[[{ kind: "invalidate" }, { kind: "clear" }]]] }
    );
  }, 180_000);
});

type TurnStep = "query" | "set" | "clear";

const turnSteps = fc.array(fc.constantFrom<TurnStep>("query", "set", "clear"), { maxLength: 4 });

function FetchingText({ entry }: { readonly entry: QueryEntry<string, number> }) {
  const fetching = useIsFetching(entry);

  return <p>{fetching ? "fetching" : "idle"}</p>;
}

function SetOnMount({ entry }: { readonly entry: QueryEntry<string, number> }) {
  const client = useQueryClient();

  useLayoutEffect(() => {
    client.set(entry, "W");
  }, [client, entry]);

  return null;
}

function MountDuringAction({
  entry,
  action,
}: {
  readonly entry: QueryEntry<string, number>;
  readonly action: Promise<undefined>;
}) {
  const [, startUpload] = useTransition();
  const [mounted, setMounted] = useState(false);

  return (
    <>
      {mounted ? (
        <>
          <FetchingText entry={entry} />
          <SetOnMount entry={entry} />
        </>
      ) : null}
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
          setMounted(true);
        }}
      >
        mount
      </button>
    </>
  );
}

describe("useIsFetching that mounts during an Action and sees its fetch end before it subscribes, for any later turn that starts a fetch", () => {
  it("shows the client's fetching state as soon as the turn is delivered", async () => {
    await fc.assert(
      fc.asyncProperty(turnSteps, async (rest) => {
        const { calls, letters } = controlledQueries();
        const client = createTestClient();
        const entry = letters.letter(1);
        const action = Promise.withResolvers<undefined>();

        const container = mount(
          <QueryProvider client={client}>
            <MountDuringAction entry={entry} action={action.promise} />
          </QueryProvider>
        );

        const click = (index: number) => {
          container.querySelectorAll("button")[index]?.click();
        };

        const shown = () => {
          return container.querySelector("p")?.textContent;
        };

        try {
          await vi.waitFor(() => {
            expect(container.querySelectorAll("button")).toHaveLength(2);
          });
          click(0);
          await sleep(20);
          void Promise.allSettled([client.query(entry)]);
          await sleep(20);
          click(1);
          await sleep(20);
          expect(shown()).toBe("fetching");
          expect(isClientFetching(client, entry)).toBeFalsy();

          client.clear();
          void Promise.allSettled([client.query(entry)]);
          let clearedRunningFetch = false;

          for (const step of rest) {
            if (step === "query") {
              void Promise.allSettled([client.query(entry)]);
            } else if (step === "set") {
              client.set(entry, "S");
            } else {
              clearedRunningFetch ||= isClientFetching(client, entry);
              client.clear();
            }
          }

          await sleep(20);
          expect(shown()).toBe(
            isClientFetching(client, entry) || !clearedRunningFetch ? "fetching" : "idle"
          );
        } finally {
          action.resolve(undefined);
          unmountAll();

          for (const call of calls) {
            call.resolve("Z");
          }
        }
      }),
      { numRuns: 20, examples: [[["set"]], [["clear"]]] }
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
