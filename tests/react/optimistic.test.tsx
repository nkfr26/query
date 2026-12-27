import { setTimeout as sleep } from "node:timers/promises";

import { Suspense, useActionState, useLayoutEffect, useState, useTransition } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  defineMutation,
  defineQueries,
  QueryProvider,
  useIsFetching,
  useMutation,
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
  const { data, confirmed } = useQuery(entry);
  const isFetching = useIsFetching(entry);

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

  it("gives updaters no structural sharing", async () => {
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
          {`same=${data === confirmed} sameItems=${sameItems} count=${data.length} confirmed=${confirmed.length}`}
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

interface Item {
  readonly id: number;
  readonly value: number;
}

interface ActionHandle {
  current: ((payload: { readonly optimistic: Optimistic }) => void) | undefined;
}

interface LaneHandle {
  current: ((count: number) => void) | undefined;
}

function ItemView({
  entry,
  onCommit,
}: {
  readonly entry: QueryEntry<Item>;
  readonly onCommit: (shown: string) => void;
}) {
  const { data, confirmed } = useQuery(entry);
  const shown = `data=${data.value} confirmed=${confirmed.value}`;

  useLayoutEffect(() => {
    onCommit(shown);
  });

  return <p>{shown}</p>;
}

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
  readonly handleRef: ActionHandle;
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

function LaneBurner({ burnerRef }: { readonly burnerRef: LaneHandle }) {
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

async function burnLanes(burnerRef: LaneHandle, count: number): Promise<void> {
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
  const handleRef: ActionHandle = { current: undefined };
  const burnerRef: LaneHandle = { current: undefined };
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
    await vi.waitFor(() => {
      expect(commits.at(-1)).toBe("data=1001 confirmed=10");
    });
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

describe("useActionState queued optimistic actions across transition lanes", () => {
  it("commits the response once, and never the failed prediction, across all ten lanes", async () => {
    await expect(runQueues(1, TRANSITION_LANES)).resolves.toStrictEqual(
      Array.from({ length: TRANSITION_LANES }, () => {
        return ["data=15 confirmed=15"];
      })
    );
  }, 60_000);
});
