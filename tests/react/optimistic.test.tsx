import { setTimeout as sleep } from "node:timers/promises";

import { Suspense, useState, useTransition } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

import {
  defineMutation,
  defineQueries,
  QueryProvider,
  useMutation,
  useQueries,
  useQuery,
} from "../../src/index.ts";
import type { QueryClient, QueryEntry } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { changes, CommitLog, mount } from "../support/mount.tsx";

type Optimistic = (context: { readonly set: QueryClient["set"] }) => void;

const unfinished: (() => void)[] = [];

function controlled<T>(value: T): PromiseWithResolvers<T> {
  const call = Promise.withResolvers<T>();

  unfinished.push(() => {
    call.resolve(value);
  });

  return call;
}

function controlledQueries() {
  const calls: PromiseWithResolvers<string>[] = [];

  const fn = vi.fn<(id: number) => Promise<string>>(async () => {
    const call = controlled("end");
    calls.push(call);

    return await call.promise;
  });

  return { calls, fn, letters: defineQueries("letters", { letter: fn }) };
}

function controlledMutation() {
  const sent = controlled(null);

  const rename = defineMutation(async (_next: string) => {
    return await sent.promise;
  });

  return { sent, rename };
}

function Letter({ entry }: { readonly entry: QueryEntry<string> }) {
  const { data, confirmed, isFetching } = useQuery(entry);

  return <p>{`data=${data} confirmed=${confirmed} fetching=${isFetching}`}</p>;
}

function RenameButton({
  rename,
  optimistic,
  inTransition,
}: {
  readonly rename: ReturnType<typeof controlledMutation>["rename"];
  readonly optimistic: Optimistic;
  readonly inTransition: boolean;
}) {
  const { mutate } = useMutation(rename);
  const [isPending, startTransition] = useTransition();

  return (
    <button
      type="button"
      onClick={() => {
        if (inTransition) {
          startTransition(async () => {
            await mutate({ input: "B", optimistic });
          });
        } else {
          void mutate({ input: "B", optimistic });
        }
      }}
    >
      {`pending=${isPending}`}
    </button>
  );
}

function star(old: string): string {
  return `${old}*`;
}

function show(client: QueryClient, entry: QueryEntry<string>): HTMLElement {
  return mount(
    <QueryProvider client={client}>
      <Suspense fallback={<p>loading</p>}>
        <Letter entry={entry} />
      </Suspense>
    </QueryProvider>
  );
}

function render(
  client: QueryClient,
  entry: QueryEntry<string>,
  {
    rename,
    optimistic,
    inTransition = true,
  }: {
    readonly rename: ReturnType<typeof controlledMutation>["rename"];
    readonly optimistic: Optimistic;
    readonly inTransition?: boolean;
  }
) {
  const log: string[] = [];

  const container = mount(
    <QueryProvider client={client}>
      <CommitLog log={log} selector="p, button">
        <Suspense fallback={<p>loading</p>}>
          <Letter entry={entry} />
        </Suspense>
        <RenameButton rename={rename} optimistic={optimistic} inTransition={inTransition} />
      </CommitLog>
    </QueryProvider>
  );

  return {
    log,
    click: () => {
      container.querySelector("button")?.click();
    },
  };
}

async function settle() {
  await sleep(30);
}

async function finishAll(): Promise<void> {
  const finishes = unfinished.splice(0);

  if (finishes.length === 0) {
    return;
  }

  for (const finish of finishes) {
    finish();
  }

  await settle();
  await finishAll();
}

describe("optimistic updates", () => {
  afterEach(async () => {
    await finishAll();
    vi.unstubAllGlobals();
  });

  it("shows the prediction at once and the refetched data with the end, caller in useTransition", async () => {
    const { letters, calls } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");

    const { log, click } = render(client, letters.letter(1), {
      rename,
      optimistic: ({ set }) => {
        set(letters.letter(1), star);
      },
    });

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();
    await settle();
    sent.resolve(null);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await settle();
    calls[0]?.resolve("B");
    await vi.waitFor(() => {
      expect(log.at(-1)).toContain("pending=false");
      expect(log.length).toBeGreaterThan(2);
    });
    await settle();

    expect(log).toStrictEqual([
      "data=A confirmed=A fetching=false | pending=false",
      "data=A* confirmed=A fetching=false | pending=true",
      "data=A* confirmed=A fetching=true | pending=true",
      "data=B confirmed=B fetching=false | pending=false",
    ]);
  });

  it("shows the same commits when the caller is outside any transition", async () => {
    const { letters, calls } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");

    const { log, click } = render(client, letters.letter(1), {
      rename,
      inTransition: false,
      optimistic: ({ set }) => {
        set(letters.letter(1), star);
      },
    });

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();
    await settle();
    sent.resolve(null);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await settle();
    calls[0]?.resolve("B");
    await vi.waitFor(() => {
      expect(log.at(-1)).toContain("data=B");
    });
    await settle();

    expect(log).toStrictEqual([
      "data=A confirmed=A fetching=false | pending=false",
      "data=A* confirmed=A fetching=false | pending=false",
      "data=A* confirmed=A fetching=true | pending=false",
      "data=B confirmed=B fetching=false | pending=false",
    ]);
  });

  it("goes back to the value before the prediction when fn fails", async () => {
    const { letters, fn } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");

    const { log, click } = render(client, letters.letter(1), {
      rename,
      optimistic: ({ set }) => {
        set(letters.letter(1), star);
      },
    });

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();
    await settle();
    sent.reject(new Error("409 Conflict"));
    await vi.waitFor(() => {
      expect(log.at(-1)).toContain("pending=false");
      expect(log.length).toBeGreaterThan(2);
    });

    expect(log).toStrictEqual([
      "data=A confirmed=A fetching=false | pending=false",
      "data=A* confirmed=A fetching=false | pending=true",
      "data=A confirmed=A fetching=false | pending=false",
    ]);
    expect(fn).not.toHaveBeenCalled();
  });

  it("goes back to the value before the prediction when the mutation ends after a failed refetch", async () => {
    const { letters, calls } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const onError = vi.fn<() => void>();
    const client = createTestClient({ queries: { onError } });
    client.set(letters.letter(1), "A");

    const { log, click } = render(client, letters.letter(1), {
      rename,
      optimistic: ({ set }) => {
        set(letters.letter(1), star);
      },
    });

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();
    await settle();
    sent.resolve(null);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await settle();
    calls[0]?.reject(new Error("500 Internal Server Error"));
    await vi.waitFor(() => {
      expect(log.at(-1)).toContain("pending=false");
      expect(log.length).toBeGreaterThan(2);
    });
    await settle();

    expect(log).toStrictEqual([
      "data=A confirmed=A fetching=false | pending=false",
      "data=A* confirmed=A fetching=false | pending=true",
      "data=A* confirmed=A fetching=true | pending=true",
      "data=A confirmed=A fetching=false | pending=false",
    ]);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("applies the updaters to a useQuery that mounts during the mutation", async () => {
    const { letters, calls } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    client.set(letters.letter(2), "B");

    const { log, click } = render(client, letters.letter(1), {
      rename,
      optimistic: ({ set }) => {
        set(letters.letter, star);
      },
    });

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();
    await settle();
    const modalLog: string[] = [];

    function Modal() {
      const [ticks, setTicks] = useState(0);

      return (
        <>
          <Letter entry={letters.letter(2)} />
          <button
            type="button"
            onClick={() => {
              setTicks(ticks + 1);
            }}
          >
            {`ticks=${ticks}`}
          </button>
        </>
      );
    }

    const modal = mount(
      <QueryProvider client={client}>
        <CommitLog log={modalLog} selector="p, button">
          <Modal />
        </CommitLog>
      </QueryProvider>
    );

    await settle();

    expect(new Set(modalLog)).toStrictEqual(
      new Set(["data=B* confirmed=B fetching=false | ticks=0"])
    );

    sent.resolve(null);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    calls[1]?.resolve("B2");
    await settle();
    modal.querySelector("button")?.click();
    await settle();

    expect(modalLog.at(-1)).toBe("data=B* confirmed=B fetching=true | ticks=1");

    calls[0]?.resolve("A2");
    await vi.waitFor(() => {
      expect(modalLog.at(-1)).toBe("data=B2 confirmed=B2 fetching=false | ticks=1");
    });

    expect(modalLog.join("\n")).not.toContain("data=B confirmed=B");
  });

  it("applies the updaters to every element of useQueries that a definition covers", async () => {
    const { letters } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    client.set(letters.letter(2), "B");

    function Pair() {
      const [first, second] = useQueries([letters.letter(1), letters.letter(2)]);
      const { mutate } = useMutation(rename);

      return (
        <button
          type="button"
          onClick={() => {
            void mutate({
              input: "B",
              optimistic: ({ set }) => {
                set(letters.letter, (old, { input }) => {
                  return `${old}${input}`;
                });
              },
            });
          }}
        >
          {`${first.data} ${second.data}`}
        </button>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <Pair />
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(container.textContent).toBe("A B");
    });

    container.querySelector("button")?.click();

    await vi.waitFor(() => {
      expect(container.textContent).toBe("A1 B2");
    });

    sent.resolve(null);
  });

  it("keeps the prediction on an element whose refetch settled while another refetch runs", async () => {
    const { letters, calls } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    client.set(letters.letter(2), "B");

    function Pair() {
      const [first, second] = useQueries([letters.letter(1), letters.letter(2)]);
      const [clicks, setClicks] = useState(0);

      return (
        <button
          type="button"
          onClick={() => {
            setClicks(clicks + 1);
          }}
        >
          {`${first.data} ${second.data} clicks=${clicks}`}
        </button>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <Pair />
        <RenameButton
          rename={rename}
          inTransition
          optimistic={({ set }) => {
            set(letters.letter, star);
          }}
        />
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(container.querySelector("button")?.textContent).toBe("A B clicks=0");
    });
    const [pair, renameButton] = container.querySelectorAll("button");

    renameButton?.click();
    await settle();
    sent.resolve(null);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    calls[1]?.resolve("B2");
    await settle();
    pair?.click();
    await vi.waitFor(() => {
      expect(pair?.textContent).toContain("clicks=1");
    });

    expect(pair?.textContent).toBe("A* B* clicks=1");
  });

  it("keeps the prediction of a failed mutation while an earlier one runs", async () => {
    const { letters } = controlledQueries();
    const earlier = controlledMutation();
    const later = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    const letter = letters.letter(1);

    function TwoButtons() {
      const { data } = useQuery(letter);
      const { mutate: first } = useMutation(earlier.rename);
      const { mutate: second } = useMutation(later.rename);
      const [clicks, setClicks] = useState(0);

      return (
        <>
          <p>{`${data} clicks=${clicks}`}</p>
          {(
            [
              ["1", first],
              ["2", second],
            ] as const
          ).map(([suffix, mutate]) => {
            return (
              <button
                key={suffix}
                type="button"
                onClick={() => {
                  void mutate({
                    input: suffix,
                    optimistic: ({ set }) => {
                      set(letter, (old) => {
                        return `${old}${suffix}`;
                      });
                    },
                  });
                }}
              >
                {suffix}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => {
              setClicks(clicks + 1);
            }}
          >
            click
          </button>
        </>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <TwoButtons />
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("A clicks=0");
    });
    const [one, two, clickOnce] = container.querySelectorAll("button");

    one?.click();
    two?.click();
    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("A12 clicks=0");
    });
    later.sent.reject(new Error("409 Conflict"));
    await settle();
    clickOnce?.click();
    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toContain("clicks=1");
    });

    expect(container.querySelector("p")?.textContent).toBe("A12 clicks=1");

    earlier.sent.reject(new Error("409 Conflict"));
  });

  it("applies the updaters it holds and those that arrived while showing another entry", async () => {
    const { letters } = controlledQueries();
    const earlier = controlledMutation();
    const later = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    client.set(letters.letter(2), "B");
    const log: string[] = [];

    function Switching() {
      const [id, setId] = useState(1);
      const { data } = useQuery(letters.letter(id));
      const { mutate: first } = useMutation(earlier.rename);
      const { mutate: second } = useMutation(later.rename);

      return (
        <>
          <p>{data}</p>
          <button
            type="button"
            onClick={() => {
              void first({
                input: "1",
                optimistic: ({ set }) => {
                  set(letters.letter(1), (old) => {
                    return `${old}1`;
                  });
                },
              });
            }}
          >
            first
          </button>
          <button
            type="button"
            onClick={() => {
              void second({
                input: "2",
                optimistic: ({ set }) => {
                  set(letters.letter(1), (old) => {
                    return `${old}2`;
                  });
                },
              });
            }}
          >
            second
          </button>
          <button
            type="button"
            onClick={() => {
              setId(id === 1 ? 2 : 1);
            }}
          >
            switch
          </button>
        </>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <CommitLog log={log}>
          <Switching />
        </CommitLog>
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("A");
    });
    const [first, second, switchLetter] = container.querySelectorAll("button");

    first?.click();
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("A1");
    });
    switchLetter?.click();
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("B");
    });
    second?.click();
    await settle();
    const shown = log.length;
    switchLetter?.click();
    await settle();

    expect(changes(log.slice(shown))).toStrictEqual(["A12"]);

    earlier.sent.reject(new Error("409 Conflict"));
    later.sent.reject(new Error("409 Conflict"));
  });

  it("treats a value given to set as an updater that returns it", async () => {
    const { letters } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");

    const { log, click } = render(client, letters.letter(1), {
      rename,
      optimistic: ({ set }) => {
        set(letters.letter(1), "V");
      },
    });

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();

    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=V confirmed=A fetching=false | pending=true");
    });

    sent.reject(new Error("409 Conflict"));
  });

  it("skips an updater that throws, reports it, and applies the others", async () => {
    const reported = vi.fn<typeof globalThis.reportError>();
    vi.stubGlobal("reportError", reported);
    const { letters } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    const bug = new TypeError("old.map is not a function");

    const log: string[] = [];

    function Page() {
      const { mutate } = useMutation(rename);
      const [renders, setRenders] = useState(0);

      return (
        <>
          <Letter entry={letters.letter(1)} />
          <button
            type="button"
            onClick={() => {
              void mutate({
                input: "B",
                optimistic: ({ set }) => {
                  set(letters.letter(1), () => {
                    throw bug;
                  });
                  set(letters.letter(1), star);
                },
              });
            }}
          >
            rename
          </button>
          <button
            type="button"
            onClick={() => {
              setRenders(renders + 1);
            }}
          >
            render again {renders}
          </button>
        </>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <ErrorBoundary fallback={<p>boundary</p>}>
          <CommitLog log={log}>
            <Page />
          </CommitLog>
        </ErrorBoundary>
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    container.querySelector("button")?.click();

    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=A* confirmed=A fetching=false");
    });
    const [, renderAgain] = container.querySelectorAll("button");
    renderAgain?.click();
    await vi.waitFor(() => {
      expect(renderAgain?.textContent).toBe("render again 1");
    });
    renderAgain?.click();
    await vi.waitFor(() => {
      expect(renderAgain?.textContent).toBe("render again 2");
    });
    expect(log.at(-1)).toBe("data=A* confirmed=A fetching=false");
    expect(reported).toHaveBeenCalledExactlyOnceWith(bug);
    expect(log).not.toContain("boundary");

    sent.reject(new Error("409 Conflict"));
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=A confirmed=A fetching=false");
    });
  });

  it("reports an optimistic function that throws, even after a set, and sends the mutation without a prediction", async () => {
    const reported = vi.fn<typeof globalThis.reportError>();
    vi.stubGlobal("reportError", reported);
    const { letters, calls } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    const bug = new TypeError("todoQueries is undefined");

    const { log, click } = render(client, letters.letter(1), {
      rename,
      optimistic: ({ set }) => {
        set(letters.letter(1), (old) => {
          return `${old}*`;
        });

        throw bug;
      },
    });

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();
    await settle();
    sent.resolve(null);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    calls[0]?.resolve("B");
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=B confirmed=B fetching=false | pending=false");
    });

    expect(reported).toHaveBeenCalledExactlyOnceWith(bug);
    expect(log.join("\n")).not.toContain("*");
  });

  it("gives updaters no structural sharing, and select the prediction", async () => {
    const { sent, rename } = controlledMutation();
    const client = createTestClient();

    const listQueries = defineQueries("lists", {
      list: () => {
        return [{ id: 1 }, { id: 2 }];
      },
    });

    await client.query(listQueries.list());

    function List() {
      const { data, confirmed } = useQuery(listQueries.list());

      const { data: count } = useQuery({
        ...listQueries.list(),
        select: (items) => {
          return items.length;
        },
      });

      const { mutate } = useMutation(rename);

      const sameItems = confirmed.every((item, index) => {
        return item === data[index];
      });

      return (
        <button
          type="button"
          onClick={() => {
            void mutate({
              input: "B",
              optimistic: ({ set }) => {
                set(listQueries.list(), (old) => {
                  return [
                    ...old.map((item) => {
                      return { ...item };
                    }),
                    { id: 3 },
                  ];
                });
              },
            });
          }}
        >
          {`same=${data === confirmed} sameItems=${sameItems} count=${count} confirmed=${confirmed.length}`}
        </button>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <List />
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(container.textContent).toBe("same=true sameItems=true count=2 confirmed=2");
    });

    container.querySelector("button")?.click();

    await vi.waitFor(() => {
      expect(container.textContent).toBe("same=false sameItems=false count=3 confirmed=2");
    });
    expect(client.get(listQueries.list())).toStrictEqual([{ id: 1 }, { id: 2 }]);

    sent.reject(new Error("409 Conflict"));
  });
});

describe("the entries an optimistic set points to", () => {
  afterEach(finishAll);

  it.each([
    ["an empty invalidates", true],
    ["the default invalidate", false],
  ])(
    "refetches them with %s and staleTime Infinity, except those updates wrote",
    async (_, narrowed) => {
      const labels = vi.fn<(id: number) => string>((id) => {
        return `label ${id}`;
      });

      const labelQueries = defineQueries("labels", { label: { fn: labels, staleTime: Infinity } });

      const renameLabel = narrowed
        ? defineMutation({
            fn: (id: number) => {
              return id;
            },
            updates: ({ data, set }) => {
              set(labelQueries.label(data), "written");
            },
            invalidates: [],
          })
        : defineMutation({
            fn: (id: number) => {
              return id;
            },
            updates: ({ data, set }) => {
              set(labelQueries.label(data), "written");
            },
          });

      const client = createTestClient();
      client.set(labelQueries.label(1), "label 1");
      client.set(labelQueries.label(2), "label 2");

      function Labels() {
        const [first, second] = useQueries([labelQueries.label(1), labelQueries.label(2)]);
        const { mutate } = useMutation(renameLabel);
        const [isPending, startTransition] = useTransition();

        return (
          <button
            type="button"
            onClick={() => {
              startTransition(async () => {
                await mutate({
                  input: 2,
                  optimistic: ({ set }) => {
                    set(labelQueries.label, (old) => {
                      return `${old}*`;
                    });
                  },
                });
              });
            }}
          >
            {`${first.data} | ${second.data} | pending=${isPending}`}
          </button>
        );
      }

      const container = mount(
        <QueryProvider client={client}>
          <Labels />
        </QueryProvider>
      );

      await vi.waitFor(() => {
        expect(container.textContent).toBe("label 1 | label 2 | pending=false");
      });

      container.querySelector("button")?.click();

      await vi.waitFor(() => {
        expect(container.textContent).toBe("label 1 | written | pending=false");
      });
      expect(labels.mock.calls).toStrictEqual([[1, expect.anything()]]);
    }
  );
});

describe("awaits and optimistic sets", () => {
  afterEach(finishAll);

  it("waits for the entry an optimistic set targets outside awaits, and lets the others land later", async () => {
    const { letters, calls } = controlledQueries();
    const sent = controlled(null);

    const rename = defineMutation({
      fn: async (_next: string) => {
        return await sent.promise;
      },
      awaits: [],
    });

    const client = createTestClient();
    client.set(letters.letter(1), "A");
    client.set(letters.letter(2), "B");

    const { log, click } = render(client, letters.letter(1), {
      rename,
      optimistic: ({ set }) => {
        set(letters.letter(1), star);
      },
    });

    const other = show(client, letters.letter(2));

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();
    await settle();
    sent.resolve(null);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    await settle();
    calls[0]?.resolve("A2");
    await vi.waitFor(() => {
      expect(log.at(-1)).toContain("pending=false");
      expect(log.length).toBeGreaterThan(2);
    });
    await settle();

    expect(log).toStrictEqual([
      "data=A confirmed=A fetching=false | pending=false",
      "data=A* confirmed=A fetching=false | pending=true",
      "data=A* confirmed=A fetching=true | pending=true",
      "data=A2 confirmed=A2 fetching=false | pending=false",
    ]);
    expect(other.textContent).toBe("data=B confirmed=B fetching=true");

    calls[1]?.resolve("B2");

    await vi.waitFor(() => {
      expect(other.textContent).toBe("data=B2 confirmed=B2 fetching=false");
    });
  });
});

describe("when updaters stop reaching new components", () => {
  afterEach(finishAll);

  it("stops at the write of updates for the entries updates wrote", async () => {
    const { letters, calls } = controlledQueries();
    const sent = controlled(2);

    const rename = defineMutation({
      fn: async (_next: string) => {
        return await sent.promise;
      },
      updates: ({ data, set }) => {
        set(letters.letter(data), "W");
      },
    });

    const client = createTestClient();
    client.set(letters.letter(1), "A");
    client.set(letters.letter(2), "B");
    show(client, letters.letter(1));

    function Rename() {
      const { mutate } = useMutation(rename);

      return (
        <button
          type="button"
          onClick={() => {
            void mutate({
              input: "W",
              optimistic: ({ set }) => {
                set(letters.letter, star);
              },
            });
          }}
        >
          rename
        </button>
      );
    }

    const button = mount(
      <QueryProvider client={client}>
        <Rename />
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(button.textContent).toBe("rename");
    });
    button.querySelector("button")?.click();
    await settle();

    const before = show(client, letters.letter(2));
    await vi.waitFor(() => {
      expect(before.textContent).toBe("data=B* confirmed=B fetching=false");
    });

    sent.resolve(2);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    const later = show(client, letters.letter(2));

    await vi.waitFor(() => {
      expect(later.textContent).toBe("data=W confirmed=W fetching=false");
    });

    calls[0]?.resolve("A2");
  });

  it("stops at the remove of updates for the entries updates removed", async () => {
    const { letters, calls } = controlledQueries();
    const sent = controlled(2);

    const removeLetter = defineMutation({
      fn: async (_id: number) => {
        return await sent.promise;
      },
      updates: ({ data, remove }) => {
        remove(letters.letter(data));
      },
    });

    const client = createTestClient();
    client.set(letters.letter(1), "A");
    client.set(letters.letter(2), "B");
    show(client, letters.letter(1));
    const before = show(client, letters.letter(2));

    function Remove() {
      const { mutate } = useMutation(removeLetter);

      return (
        <button
          type="button"
          onClick={() => {
            void mutate({
              input: 2,
              optimistic: ({ set }) => {
                set(letters.letter, star);
              },
            });
          }}
        >
          remove
        </button>
      );
    }

    const button = mount(
      <QueryProvider client={client}>
        <Remove />
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(button.textContent).toBe("remove");
    });
    button.querySelector("button")?.click();
    await vi.waitFor(() => {
      expect(before.textContent).toBe("data=B* confirmed=B fetching=false");
    });

    sent.resolve(2);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    const later = show(client, letters.letter(2));

    await vi.waitFor(() => {
      expect(later.textContent).toBe("data=B confirmed=B fetching=false");
    });

    calls[0]?.resolve("A2");
  });

  it("stops at the invalidate for the entries the mutation only marks stale", async () => {
    const { letters, calls } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    client.set(letters.letter(3), "C");

    const { log, click } = render(client, letters.letter(1), {
      rename,
      optimistic: ({ set }) => {
        set(letters.letter, star);
      },
    });

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();
    await settle();
    sent.resolve(null);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    const later = show(client, letters.letter(3));

    await vi.waitFor(() => {
      expect(later.textContent).toBe("data=C confirmed=C fetching=true");
    });

    calls[0]?.resolve("A2");
    calls[1]?.resolve("C2");
  });

  it("stops when the refetch of the entry settles, while other refetches run", async () => {
    const { letters, calls } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    client.set(letters.letter(2), "B");
    show(client, letters.letter(2));

    const { log, click } = render(client, letters.letter(1), {
      rename,
      optimistic: ({ set }) => {
        set(letters.letter, star);
      },
    });

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();
    await settle();
    sent.resolve(null);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    calls[1]?.resolve("B2");
    await settle();
    const later = show(client, letters.letter(2));

    await vi.waitFor(() => {
      expect(later.textContent).toBe("data=B2 confirmed=B2 fetching=false");
    });
    expect(log.at(-1)).toContain("pending=true");

    calls[0]?.resolve("A2");
  });

  it("stops at clear(), and the useQuery that held the prediction shows the fallback until the mutation ends", async () => {
    const { letters, calls } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");

    const { log, click } = render(client, letters.letter(1), {
      rename,
      optimistic: ({ set }) => {
        set(letters.letter(1), star);
      },
    });

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();
    await settle();
    client.clear();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    const later = show(client, letters.letter(1));
    calls[0]?.resolve("Z");

    await vi.waitFor(() => {
      expect(later.textContent).toBe("data=Z confirmed=Z fetching=false");
    });
    await settle();
    const whileRunning = log.at(-1);

    sent.resolve(null);
    await vi.waitFor(() => {
      expect(log.at(-1)).toContain("pending=false");
    });

    expect(whileRunning).toBe("loading | pending=true");
    expect(log.at(-1)).toBe("data=Z confirmed=Z fetching=false | pending=false");
    expect(log).not.toContain("data=Z* confirmed=Z fetching=false | pending=true");
  });

  it("does not apply a prediction from before clear() to the data fetched after it", async () => {
    const { letters, calls } = controlledQueries();
    const { sent, rename } = controlledMutation();
    const client = createTestClient();
    client.set(letters.letter(1), "A");

    const { log, click } = render(client, letters.letter(1), {
      rename,
      optimistic: ({ set }) => {
        set(letters.letter(1), star);
      },
    });

    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click();
    await settle();
    client.clear();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    calls[0]?.resolve("Z");
    await settle();
    void client.invalidate(letters.letter(1));
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    await settle();

    expect(log.at(-1)).toBe("data=Z confirmed=Z fetching=true | pending=true");

    calls[1]?.resolve("Z2");
    sent.resolve(null);
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=Z2 confirmed=Z2 fetching=false | pending=false");
    });

    expect(log.join("\n")).not.toContain("Z*");
  });
});

describe("optimistic types", () => {
  it("takes optimistic in useMutation calls and not in client.mutate", () => {
    const { letters } = controlledQueries();

    const clearCompletedTodos = defineMutation(async () => {
      await sleep(0);
    });

    function ClearCompletedButton() {
      const { mutate: clearCompleted } = useMutation(clearCompletedTodos);

      return (
        <button
          type="button"
          onClick={() => {
            void clearCompleted({
              optimistic: ({ set }) => {
                set(letters.letter, (old) => {
                  return old.trim();
                });
                // @ts-expect-error a definition takes an updater, not a value
                set(letters.letter, "A");
              },
            });
          }}
        >
          Clear completed
        </button>
      );
    }

    const misuse = (client: QueryClient) => {
      void client.mutate(clearCompletedTodos, {
        // @ts-expect-error client.mutate has no screen to show a prediction on
        optimistic: () => {
          return null;
        },
      });
    };

    expectTypeOf(ClearCompletedButton).toBeFunction();
    expectTypeOf(misuse).toBeFunction();
  });
});
