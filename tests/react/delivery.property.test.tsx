import { setTimeout as sleep } from "node:timers/promises";

import * as fc from "fast-check";
import { Profiler, StrictMode, Suspense, useLayoutEffect, useState, useTransition } from "react";
import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "react-error-boundary";
import { describe, expect, it, vi } from "vite-plus/test";

import { INTERNAL } from "../../src/core/types.ts";
import { defineQueries, QueryProvider, useQueries, useQuery } from "../../src/index.ts";
import type { QueryClient, QueryEntry, QueryResult } from "../../src/index.ts";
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

// renders is a prop, so that a parent render reaches Status also when React Compiler memoizes it
function Status({
  entry,
  renders,
}: {
  readonly entry: Parameters<typeof useQuery<string>>[0];
  readonly renders: number;
}) {
  const { data, isFetching } = useQuery(entry);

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
  readonly onStatusRender: () => void;
}) {
  const [, startUpload] = useTransition();
  const [renders, setRenders] = useState(0);

  return (
    <>
      <Suspense fallback={<p>loading</p>}>
        <Profiler id="status" onRender={onStatusRender}>
          <Status entry={entry} renders={renders} />
        </Profiler>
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
            onStatusRender={() => {
              const element = shown();

              // the cache is read when Status commits, since React Compiler reuses a client.get
              // from its render; a commit that does not render Status keeps what it showed
              commits.push({
                shown: element?.textContent ?? "",
                read: element?.hasAttribute("title") === true ? client.get(entry) : undefined,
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

function Letter({ entry }: { readonly entry: Parameters<typeof useQuery<string>>[0] }) {
  const { data, isFetching } = useQuery(entry);

  return <p>{`${data} ${isFetching ? "fetching" : "idle"}`}</p>;
}

function Upload({ action }: { readonly action: Promise<undefined> }) {
  const [, startUpload] = useTransition();

  return (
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
  );
}

async function duringAction(run: (endAction: () => void) => Promise<void>): Promise<void> {
  const action = Promise.withResolvers<undefined>();
  const upload = mount(<Upload action={action.promise} />);

  const endAction = () => {
    action.resolve(undefined);
  };

  try {
    await vi.waitFor(() => {
      expect(upload.querySelector("button")).not.toBeNull();
    });
    upload.querySelector("button")?.click();
    await sleep(20);
    await run(endAction);
  } finally {
    // a running Action delays every transition, including those of the next run
    endAction();
    unmountAll();
  }
}

describe("components that mount during an Action with a stale entry, for any number of roots and components per root", () => {
  it("all show the refetch while it runs, and its result once the Action ends", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 1, maxLength: 3 }),
        async (groups) => {
          const { calls, letters } = controlledQueries();
          const client = createTestClient();
          const entry = letters.letter(1);
          client.set(entry, "A");

          await duringAction(async (endAction) => {
            void client.invalidate(entry);

            const containers = await Promise.all(
              groups.map(async (size, group) => {
                await sleep(20 * group);

                return mount(
                  <QueryProvider client={client}>
                    <Suspense fallback={<p>loading</p>}>
                      {Array.from({ length: size }, (_, index) => {
                        return <Letter key={index} entry={entry} />;
                      })}
                    </Suspense>
                  </QueryProvider>
                );
              })
            );

            const shown = () => {
              return containers.flatMap((container) => {
                return [...container.querySelectorAll("p")].map((element) => {
                  return element.textContent;
                });
              });
            };

            const everyLetter = (text: string) => {
              return groups.flatMap((size) => {
                return Array.from({ length: size }, () => {
                  return text;
                });
              });
            };

            await sleep(20);
            expect(calls).toHaveLength(1);
            expect(shown()).toStrictEqual(everyLetter("A fetching"));

            calls[0]?.resolve("B");
            endAction();

            await vi.waitFor(() => {
              expect(shown()).toStrictEqual(everyLetter("B idle"));
            });
          });
        }
      ),
      { numRuns: 20, examples: [[[1]], [[2]], [[1, 2]]] }
    );
  }, 180_000);
});

function textOf(result: QueryResult<string>): string {
  return `${result.data} ${result.isFetching ? "fetching" : "idle"}`;
}

function Letters({
  first,
  second,
}: {
  readonly first: QueryEntry<string>;
  readonly second: QueryEntry<string>;
}) {
  const [one, two] = useQueries([first, second]);

  return (
    <>
      <p>{textOf(one)}</p>
      <p>{textOf(two)}</p>
    </>
  );
}

function Change({ change }: { readonly change: () => void }) {
  useLayoutEffect(() => {
    change();
  }, [change]);

  return null;
}

function once(change: () => void): () => void {
  let done = false;

  return () => {
    if (!done) {
      done = true;
      change();
    }
  };
}

type Kind = "start" | "set" | "clear" | "fail";

describe("a component, for any cache change between its render and its subscription, during an Action", () => {
  it("shows a fetch start or clear() at once, and other changes once the Action ends", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom<Kind>("start", "set", "clear", "fail"), async (kind) => {
        const { calls, letters } = controlledQueries();
        const client = createTestClient();
        const first = letters.letter(1);
        const second = letters.letter(2);
        client.set(first, "A");
        client.set(second, "Z");

        if (kind === "start" || kind === "set") {
          void client.invalidate(first);
        }

        if (kind === "set") {
          client.query(first).catch(() => {});
        }

        // StrictMode runs the layout effect again after the subscription, so each change runs once
        const changes = {
          start: once(() => {
            client.query(first).catch(() => {});
          }),
          set: once(() => {
            client.set(first, "B");
          }),
          clear: once(() => {
            client.clear();
          }),
          fail: once(() => {
            client.clear();

            for (const entry of [first, second]) {
              client.query(entry).catch(() => {});
              calls.at(-1)?.reject(new Error("offline"));
            }
          }),
        };

        const fetches = { start: 1, set: 1, clear: 2, fail: 2 };

        const during = {
          start: ["A fetching", "Z idle"],
          set: ["A fetching", "Z idle"],
          clear: ["loading"],
          fail: ["loading"],
        };

        const after = {
          start: ["C idle", "Z idle"],
          set: ["B idle", "Z idle"],
          clear: ["C idle", "C idle"],
          fail: ["failed"],
        };

        await duringAction(async (endAction) => {
          const container = mount(
            <QueryProvider client={client}>
              <ErrorBoundary fallback={<p>failed</p>}>
                <Suspense fallback={<p>loading</p>}>
                  <Letters first={first} second={second} />
                </Suspense>
              </ErrorBoundary>
              <Change change={changes[kind]} />
            </QueryProvider>
          );

          const shown = () => {
            return [...container.querySelectorAll("p")].flatMap((element) => {
              return element.style.display === "none" ? [] : [element.textContent];
            });
          };

          await sleep(30);
          expect(calls).toHaveLength(fetches[kind]);
          expect(shown()).toStrictEqual(during[kind]);

          endAction();

          await vi.waitFor(() => {
            for (const call of calls) {
              call.resolve("C");
            }

            expect(shown()).toStrictEqual(after[kind]);
          });
        });
      }),
      { numRuns: 8, examples: [["start"], ["set"], ["clear"], ["fail"]] }
    );
  }, 180_000);
});

const properties = ["data", "isFetching", "error"] as const;

type Property = (typeof properties)[number];

type Read =
  | { readonly kind: "invalidate" }
  | { readonly kind: "resolve"; readonly letter: string }
  | { readonly kind: "fail" }
  | { readonly kind: "set"; readonly letter: string }
  | { readonly kind: "read"; readonly property: Property };

const reads: fc.Arbitrary<Read[]> = fc.array(
  fc.oneof(
    fc.record({ kind: fc.constant("invalidate") }),
    fc.record({ kind: fc.constant("resolve"), letter }),
    fc.record({ kind: fc.constant("fail") }),
    fc.record({ kind: fc.constant("set"), letter }),
    fc.record({ kind: fc.constant("read"), property: fc.constantFrom(...properties) })
  ),
  { minLength: 1, maxLength: 10 }
);

function describeValue(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function toggled(read: readonly Property[], property: Property): readonly Property[] {
  return read.includes(property)
    ? read.filter((other) => {
        return other !== property;
      })
    : [...read, property];
}

function Reader({
  entry,
  steady,
  read,
}: {
  readonly entry: QueryEntry<string>;
  readonly steady: QueryEntry<string>;
  readonly read: readonly Property[];
}) {
  const [result, other] = useQueries([entry, steady]);

  return (
    <>
      <p>
        {read
          .map((property) => {
            return `${property}=${describeValue(result[property])}`;
          })
          .join(" ")}
      </p>
      <p>{other.data}</p>
    </>
  );
}

function Reading({
  entry,
  steady,
}: {
  readonly entry: QueryEntry<string>;
  readonly steady: QueryEntry<string>;
}) {
  const [read, setRead] = useState<readonly Property[]>(["data"]);

  return (
    <>
      <Suspense fallback={<p>loading</p>}>
        <Reader entry={entry} steady={steady} read={read} />
      </Suspense>
      {properties.map((property) => {
        return (
          <button
            key={property}
            type="button"
            title={property}
            onClick={() => {
              setRead(toggled(read, property));
            }}
          >
            {property}
          </button>
        );
      })}
    </>
  );
}

describe("a component that starts to read a property, for any changes made while it did not read it", () => {
  it("shows the newest cache in every property it reads", async () => {
    await fc.assert(
      fc.asyncProperty(reads, async (sequence) => {
        const { calls, letters } = controlledQueries();
        const client = createTestClient();
        const entry = letters.letter(1);
        client.set(entry, "A");
        const steady = letters.letter(2);
        client.set(steady, "Z");
        let read: readonly Property[] = ["data"];

        const container = mount(
          <QueryProvider client={client}>
            <Reading entry={entry} steady={steady} />
          </QueryProvider>
        );

        const newest = () => {
          const { settled, fetch } = client[INTERNAL].read(entry);

          const values = {
            data: client.get(entry),
            isFetching: fetch !== null,
            error: "error" in settled ? settled.error : undefined,
          };

          return read
            .map((property) => {
              return `${property}=${describeValue(values[property])}`;
            })
            .join(" ");
        };

        const showsNewest = async () => {
          await vi.waitFor(
            () => {
              expect(container.querySelector("p")?.textContent).toBe(newest());
            },
            { timeout: 2000 }
          );
        };

        try {
          await showsNewest();

          await inOrder(sequence.values(), async (step) => {
            if (step.kind === "invalidate") {
              void client.invalidate(entry);
            } else if (step.kind === "resolve") {
              calls.at(-1)?.resolve(step.letter);
            } else if (step.kind === "fail") {
              calls.at(-1)?.reject(new Error("offline"));
            } else if (step.kind === "set") {
              client.set(entry, step.letter);
            } else {
              read = toggled(read, step.property);
              container.querySelector<HTMLElement>(`button[title="${step.property}"]`)?.click();
            }

            await showsNewest();
          });
        } finally {
          unmountAll();

          for (const call of calls) {
            call.resolve("Z");
          }
        }
      }),
      {
        numRuns: 30,
        examples: [
          [[{ kind: "invalidate" }, { kind: "read", property: "isFetching" }]],
          [[{ kind: "invalidate" }, { kind: "fail" }, { kind: "read", property: "error" }]],
        ],
      }
    );
  }, 180_000);
});

type Before = "start" | "fail";

describe("a component that starts to read a property during an Action, for any change made before", () => {
  it("shows a fetch start at once, and other changes once the Action ends", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom<Before>("start", "fail"), async (kind) => {
        const { calls, letters } = controlledQueries();
        const client = createTestClient();
        const entry = letters.letter(1);
        client.set(entry, "A");
        const steady = letters.letter(2);
        client.set(steady, "Z");

        const property = { start: "isFetching", fail: "error" } as const;
        const during = { start: "data=A isFetching=true", fail: "data=A error=undefined" };
        const after = { start: "data=B isFetching=false", fail: "data=A error=offline" };

        await duringAction(async (endAction) => {
          const container = mount(
            <QueryProvider client={client}>
              <Reading entry={entry} steady={steady} />
            </QueryProvider>
          );

          const shown = () => {
            return container.querySelector("p")?.textContent;
          };

          await vi.waitFor(() => {
            expect(shown()).toBe("data=A");
          });

          void client.invalidate(entry);

          if (kind === "fail") {
            calls.at(-1)?.reject(new Error("offline"));
          }

          await sleep(20);
          container.querySelector<HTMLElement>(`button[title="${property[kind]}"]`)?.click();
          await sleep(20);
          expect(shown()).toBe(during[kind]);

          endAction();
          calls.at(-1)?.resolve("B");

          await vi.waitFor(() => {
            expect(shown()).toBe(after[kind]);
          });
        });
      }),
      { numRuns: 4, examples: [["start"], ["fail"]] }
    );
  }, 180_000);
});
