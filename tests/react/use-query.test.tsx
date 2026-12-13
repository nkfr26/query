import { setTimeout as sleep } from "node:timers/promises";

import { Profiler, startTransition, Suspense, useLayoutEffect, useState } from "react";
import type { ReactNode } from "react";
import { ErrorBoundary } from "react-error-boundary";
import type { FallbackProps } from "react-error-boundary";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

import { defineQueries, infinite, QueryProvider, useQueries, useQuery } from "../../src/index.ts";
import type {
  InfiniteData,
  InfiniteQueryDefinition,
  InfiniteQueryResult,
  QueryClient,
  QueryContext,
  QueryDefinition,
  QueryEntry,
  QueryResult,
  Updater,
} from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import type { TestClientOptions } from "../support/client.ts";
import { CommitLog, mount } from "../support/mount.tsx";

interface Todo {
  id: number;
  title: string;
  done: boolean;
}

function scripted(...outcomes: (Todo | Error)[]) {
  let calls = 0;

  const fn = vi.fn<(id: number) => Promise<Todo>>(async (id) => {
    calls += 1;
    await sleep(5);

    const outcome = outcomes[Math.min(calls, outcomes.length) - 1];

    if (outcome === undefined || outcome instanceof Error) {
      throw outcome ?? new Error(`no outcome for ${id}`);
    }

    return outcome;
  });

  return { fn, todoQueries: defineQueries("todos", { detail: fn }) };
}

function todo(title: string, done = false): Todo {
  return { id: 1, title, done };
}

async function fetchTodo(id: number, { signal }: QueryContext): Promise<Todo> {
  signal.throwIfAborted();

  return await Promise.resolve({ ...todo("Do Laundry"), id });
}

const markDone: Updater<Todo, number> = (old) => {
  return { ...old, done: true };
};

function later(ms: number) {
  vi.setSystemTime(Date.now() + ms);
}

// Read inside a helper so React Compiler does not hoist result.isFetching into render.
function readFetching(result: { readonly isFetching: boolean }): boolean {
  return result.isFetching;
}

function TodoText({ entry }: { readonly entry: QueryEntry<Todo> }) {
  const { data, error } = useQuery(entry);

  return <p>{`${data.title}${error instanceof Error ? ` (${error.message})` : ""}`}</p>;
}

function RetryButton({ error, resetErrorBoundary }: FallbackProps) {
  return (
    <button type="button" onClick={resetErrorBoundary}>
      {`retry after ${error instanceof Error ? error.message : "?"}`}
    </button>
  );
}

function Boundary({
  client,
  invalidate,
  children,
}: {
  readonly client: QueryClient;
  readonly invalidate: boolean;
  readonly children: ReactNode;
}) {
  return (
    <ErrorBoundary
      onReset={() => {
        if (invalidate) {
          void client.invalidate();
        }
      }}
      FallbackComponent={RetryButton}
    >
      <Suspense fallback={<p>loading</p>}>{children}</Suspense>
    </ErrorBoundary>
  );
}

function show(client: QueryClient, ui: ReactNode, invalidate = false) {
  const container = mount(
    <QueryProvider client={client}>
      <Boundary client={client} invalidate={invalidate}>
        {ui}
      </Boundary>
    </QueryProvider>
  );

  return {
    text: () => {
      return container.textContent;
    },
    retry: () => {
      container.querySelector("button")?.click();
    },
  };
}

function showStale(options: TestClientOptions, staleTime?: number) {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { fn, todoQueries } = scripted(todo("Buy Milk"));
  const client = createTestClient(options);
  client.set(todoQueries.detail(1), todo("Do Laundry"));

  function Title() {
    const { data } = useQuery(
      staleTime === undefined ? todoQueries.detail(1) : { ...todoQueries.detail(1), staleTime }
    );

    return <p>{data.title}</p>;
  }

  const view = show(client, <Title />);

  return { fn, client, todoQueries, view };
}

function focus() {
  document.dispatchEvent(new Event("visibilitychange"));
}

function FocusOnCommit({ ids }: { readonly ids: readonly number[] }) {
  useLayoutEffect(() => {
    if (ids.length === 1) {
      focus();
    }
  }, [ids]);

  return null;
}

describe("useQuery reading", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("suspends until the data arrives and does not fetch again after showing it", async () => {
    const { fn, todoQueries } = scripted(todo("Do Laundry"));
    const view = show(createTestClient(), <TodoText entry={todoQueries.detail(1)} />);

    expect(view.text()).toBe("");
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry");
    });
    await sleep(50);

    expect(fn).toHaveBeenCalledOnce();
  });

  it("keeps suspending when clear() aborts the fetch that a mounting component waits on", async () => {
    const client = createTestClient();
    let calls = 0;

    const letterQueries = defineQueries("letters", {
      letter: async (_id: number) => {
        calls += 1;

        if (calls === 1) {
          queueMicrotask(() => {
            client.clear();
          });
        }

        await sleep(20);

        return `letter ${calls}`;
      },
    });

    function Letter() {
      const { data } = useQuery(letterQueries.letter(1));

      return <p>{data}</p>;
    }

    const log: string[] = [];

    startTransition(() => {
      mount(
        <QueryProvider client={client}>
          <CommitLog log={log}>
            <Suspense fallback={<p>loading</p>}>
              <Letter />
            </Suspense>
          </CommitLog>
        </QueryProvider>
      );
    });

    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("letter 2");
    });
    expect(
      log.filter((line) => {
        return line !== "loading";
      })
    ).toStrictEqual(["letter 2"]);
  });

  it("shows data that arrives while it waits again after clear(), without suspending further", async () => {
    const client = createTestClient();
    let calls = 0;

    const letterQueries = defineQueries("letters", {
      letter: async (_id: number, context) => {
        calls += 1;

        if (calls === 1) {
          queueMicrotask(() => {
            client.clear();
          });
        }

        if (calls === 2) {
          context.client.set(letterQueries.letter(1), "pushed");
        }

        await sleep(20);

        return `letter ${calls}`;
      },
    });

    function Letter() {
      const { data } = useQuery(letterQueries.letter(1));

      return <p>{data}</p>;
    }

    const log: string[] = [];

    startTransition(() => {
      mount(
        <QueryProvider client={client}>
          <CommitLog log={log}>
            <Suspense fallback={<p>loading</p>}>
              <Letter />
            </Suspense>
          </CommitLog>
        </QueryProvider>
      );
    });

    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("pushed");
    });
    await sleep(40);
    expect(log.at(-1)).toBe("pushed");
    expect(calls).toBe(2);
  });

  it("throws a failure without data, and within 1 second throws it again without fetching", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { fn, todoQueries } = scripted(new Error("boom"), todo("Do Laundry"));
    const view = show(createTestClient(), <TodoText entry={todoQueries.detail(1)} />);

    await vi.waitFor(() => {
      expect(view.text()).toBe("retry after boom");
    });
    view.retry();
    await sleep(50);

    expect(view.text()).toBe("retry after boom");
    expect(fn).toHaveBeenCalledOnce();

    later(1000);
    view.retry();
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry");
    });

    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("fetches again at once when onReset invalidates", async () => {
    const { fn, todoQueries } = scripted(new Error("boom"), todo("Do Laundry"));
    const client = createTestClient();
    const view = show(client, <TodoText entry={todoQueries.detail(1)} />, true);

    await vi.waitFor(() => {
      expect(view.text()).toBe("retry after boom");
    });
    view.retry();
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry");
    });

    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("keeps the data and fills error when a refetch fails", async () => {
    const { todoQueries } = scripted(new Error("boom"));
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));
    const view = show(client, <TodoText entry={todoQueries.detail(1)} />);
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry");
    });

    await client.invalidate(todoQueries.detail(1));

    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry (boom)");
    });
  });

  it("uses the staleTime written for the screen", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { fn, todoQueries } = scripted(todo("Buy Milk"));
    const client = createTestClient({ queries: { staleTime: 60 * 1000 } });
    client.set(todoQueries.detail(1), todo("Do Laundry"));
    later(10 * 60 * 1000);

    function EditingTitle() {
      const { data } = useQuery({ ...todoQueries.detail(1), staleTime: Infinity });

      return <p>{data.title}</p>;
    }

    const editing = show(client, <EditingTitle />);
    await sleep(50);

    expect(editing.text()).toBe("Do Laundry");
    expect(fn).not.toHaveBeenCalled();

    const reading = show(client, <TodoText entry={todoQueries.detail(1)} />);
    await vi.waitFor(() => {
      expect(reading.text()).toBe("Buy Milk");
    });

    expect(fn).toHaveBeenCalledOnce();
  });
});

describe("reading several entries", () => {
  it("fetches every entry in parallel and returns the results in order", async () => {
    const started: string[] = [];

    const pairQueries = defineQueries("pairs", {
      left: async () => {
        started.push("left");
        await sleep(20);

        return "L";
      },
      right: async () => {
        started.push("right");
        await sleep(20);

        return 2;
      },
    });

    function Pair() {
      const [{ data: left }, { data: right }] = useQueries([
        pairQueries.left(),
        pairQueries.right(),
      ]);

      expectTypeOf(left).toEqualTypeOf<string>();
      expectTypeOf(right).toEqualTypeOf<number>();

      return <p>{`${left}${right}`}</p>;
    }

    const view = show(createTestClient(), <Pair />);
    await sleep(5);

    expect(started).toStrictEqual(["left", "right"]);

    await vi.waitFor(() => {
      expect(view.text()).toBe("L2");
    });
  });

  it.each([
    ["grows", [1], [1, 2], "Do Laundry | Buy Milk"],
    ["shrinks", [1, 2], [1], "Do Laundry"],
  ])("follows an entry list that %s", async (_, before, after, expected) => {
    const { todoQueries } = scripted(todo("Do Laundry"));
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));
    client.set(todoQueries.detail(2), todo("Buy Milk"));

    function Titles() {
      const [ids, setIds] = useState(before);

      const results = useQueries(
        ids.map((id) => {
          return todoQueries.detail(id);
        })
      );

      return (
        <button
          type="button"
          onClick={() => {
            startTransition(() => {
              setIds(after);
            });
          }}
        >
          {results
            .map(({ data }) => {
              return data.title;
            })
            .join(" | ")}
        </button>
      );
    }

    const view = show(client, <Titles />);
    await sleep(20);
    view.retry();
    await sleep(20);

    expect(view.text()).toBe(expected);
  });
});

describe("re-rendering", () => {
  it("does not commit a component that reads only data when isFetching changes", async () => {
    const { todoQueries } = scripted(todo("Do Laundry"));
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));
    const commits = { data: 0, fetching: 0 };

    function DataOnly() {
      const { data } = useQuery(todoQueries.detail(1));

      return <p>{data.title}</p>;
    }

    function Fetching() {
      const { isFetching } = useQuery(todoQueries.detail(1));

      return <p>{String(isFetching)}</p>;
    }

    mount(
      <QueryProvider client={client}>
        <Profiler
          id="data"
          onRender={() => {
            commits.data += 1;
          }}
        >
          <DataOnly />
        </Profiler>
        <Profiler
          id="fetching"
          onRender={() => {
            commits.fetching += 1;
          }}
        >
          <Fetching />
        </Profiler>
      </QueryProvider>
    );
    await sleep(20);

    expect(commits).toStrictEqual({ data: 1, fetching: 1 });

    await client.invalidate(todoQueries.detail(1));
    await sleep(20);

    expect(commits).toStrictEqual({ data: 1, fetching: 3 });
  });

  it("does not render a component again when a property read only outside render changes", async () => {
    const refetch = Promise.withResolvers<Todo>();

    const todoQueries = defineQueries("todos", {
      detail: async (_id: number) => {
        return await refetch.promise;
      },
    });

    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));
    const clicks: boolean[] = [];
    let commits = 0;

    function Refresh() {
      const result = useQuery(todoQueries.detail(1));

      return (
        <button
          type="button"
          onClick={() => {
            clicks.push(readFetching(result));
          }}
        >
          {result.data.title}
        </button>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <Profiler
          id="refresh"
          onRender={() => {
            commits += 1;
          }}
        >
          <Refresh />
        </Profiler>
      </QueryProvider>
    );

    await sleep(20);
    container.querySelector("button")?.click();
    void client.invalidate(todoQueries.detail(1));
    await sleep(20);
    container.querySelector("button")?.click();
    refetch.resolve(todo("Do Laundry"));
    await sleep(20);

    expect(commits).toBe(1);
    expect(clicks).toStrictEqual([false, false]);
  });

  it("renders a component that reads only isFetching again after clear(), so it fetches anew", async () => {
    const { fn, todoQueries } = scripted(todo("Do Laundry"), todo("Buy Milk"));
    const client = createTestClient();

    function Fetching() {
      const { isFetching } = useQuery(todoQueries.detail(1));

      return <p>{String(isFetching)}</p>;
    }

    const view = show(client, <Fetching />);
    await vi.waitFor(() => {
      expect(view.text()).toBe("false");
    });
    await sleep(20);

    client.clear();

    await vi.waitFor(() => {
      expect(fn).toHaveBeenCalledTimes(2);
    });
  });

  it("commits a selecting component only when the selected value changes", async () => {
    const { todoQueries } = scripted(todo("Do Laundry"));
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));
    let commits = 0;

    function Summary() {
      const { data } = useQuery({
        ...todoQueries.detail(1),
        select: (item) => {
          return { title: item.title };
        },
      });

      return <p>{data.title}</p>;
    }

    const container = mount(
      <QueryProvider client={client}>
        <Profiler
          id="summary"
          onRender={() => {
            commits += 1;
          }}
        >
          <Summary />
        </Profiler>
      </QueryProvider>
    );

    await sleep(20);
    client.set(todoQueries.detail(1), todo("Do Laundry", true));
    await sleep(20);

    expect(commits).toBe(1);

    client.set(todoQueries.detail(1), todo("Buy Milk", true));
    await sleep(20);

    expect(commits).toBe(2);
    expect(container.textContent).toBe("Buy Milk");
  });

  it("commits a component that reads confirmed whenever the data changes, despite select", async () => {
    const { todoQueries } = scripted(todo("Do Laundry"));
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));

    function Status() {
      const { data, confirmed } = useQuery({
        ...todoQueries.detail(1),
        select: (item) => {
          return item.title;
        },
      });

      return <p>{`${data} done=${confirmed.done}`}</p>;
    }

    const view = show(client, <Status />);
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry done=false");
    });

    client.set(todoQueries.detail(1), todo("Do Laundry", true));

    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry done=true");
    });
  });

  it("does not run a stable select again when only the component re-renders", async () => {
    const { todoQueries } = scripted(todo("Do Laundry"));
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));

    const pickTitle = vi.fn<(item: Todo) => string>((item) => {
      return item.title;
    });

    function Title() {
      const [clicks, setClicks] = useState(0);
      const { data } = useQuery({ ...todoQueries.detail(1), select: pickTitle });

      return (
        <button
          type="button"
          onClick={() => {
            setClicks(clicks + 1);
          }}
        >
          {`${data} ${clicks}`}
        </button>
      );
    }

    const view = show(client, <Title />);
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry 0");
    });
    await sleep(20);
    const calls = pickTitle.mock.calls.length;

    view.retry();
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry 1");
    });

    expect(pickTitle).toHaveBeenCalledTimes(calls);
  });

  it("renders an inline select that returns a new object on every call", async () => {
    const { todoQueries } = scripted(todo("Do Laundry"));
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));

    function Title() {
      const [clicks, setClicks] = useState(0);

      const { data } = useQuery({
        ...todoQueries.detail(1),
        select: (item: Todo) => {
          return { title: item.title, seenAt: new Date(0) };
        },
      });

      return (
        <button
          type="button"
          onClick={() => {
            setClicks(clicks + 1);
          }}
        >
          {`${data.title} ${clicks}`}
        </button>
      );
    }

    const view = show(client, <Title />);
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry 0");
    });

    view.retry();
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry 1");
    });
  });

  it("runs a new select on the same data", async () => {
    const { todoQueries } = scripted(todo("Do Laundry"));
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));

    function Prefix() {
      const [length, setLength] = useState(2);

      const { data } = useQuery({
        ...todoQueries.detail(1),
        select: (item) => {
          return item.title.slice(0, length);
        },
      });

      return (
        <button
          type="button"
          onClick={() => {
            setLength(length + 3);
          }}
        >
          {data}
        </button>
      );
    }

    const view = show(client, <Prefix />);
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do");
    });

    view.retry();

    await vi.waitFor(() => {
      expect(view.text()).toBe("Do La");
    });
  });

  it("throws to the Error Boundary when select throws on new data", async () => {
    const { todoQueries } = scripted(todo("Do Laundry"));
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));

    function Title() {
      const { data } = useQuery({
        ...todoQueries.detail(1),
        select: (item) => {
          if (item.done) {
            throw new Error("a done todo has no title");
          }

          return item.title;
        },
      });

      return <p>{data}</p>;
    }

    const view = show(client, <Title />);
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry");
    });

    client.set(todoQueries.detail(1), todo("Do Laundry", true));

    await vi.waitFor(() => {
      expect(view.text()).toBe("retry after a done todo has no title");
    });
  });
});

describe("refetching on focus and reconnect", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("refetches stale data when the window gets focus or the network comes back", async () => {
    const { fn, view } = showStale({});
    await sleep(20);
    later(1000);

    focus();
    await vi.waitFor(() => {
      expect(view.text()).toBe("Buy Milk");
    });
    later(1000);
    window.dispatchEvent(new Event("online"));
    await sleep(20);

    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("leaves data within 1 second, within staleTime, or with the flags off", async () => {
    const { fn } = showStale({ queries: { staleTime: 60 * 1000 } });
    await sleep(20);
    focus();
    later(1000);
    focus();
    window.dispatchEvent(new Event("online"));
    await sleep(20);

    expect(fn).not.toHaveBeenCalled();

    later(60 * 1000);
    const off = showStale({ queries: { refetchOnWindowFocus: false, refetchOnReconnect: false } });
    await sleep(20);
    later(1000);
    focus();
    window.dispatchEvent(new Event("online"));
    await sleep(20);

    expect(off.fn).not.toHaveBeenCalled();
  });

  it("refetches invalidated data whose refetch failed, even within staleTime", async () => {
    const { fn, client, todoQueries } = showStale({}, Infinity);
    fn.mockRejectedValueOnce(new Error("boom"));
    await sleep(20);
    await client.invalidate(todoQueries.detail(1));

    expect(fn).toHaveBeenCalledOnce();

    focus();
    await sleep(20);

    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("refetches on a focus that comes while an entry leaves useQueries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { fn, todoQueries } = scripted(todo("Buy Milk"));
    const client = createTestClient();
    client.set(todoQueries.detail(2), todo("Walk Dog"));
    client.set(todoQueries.detail(1), todo("Do Laundry"));

    function Titles() {
      const [ids, setIds] = useState([1, 2]);

      const results = useQueries(
        ids.map((id) => {
          return todoQueries.detail(id);
        })
      );

      return (
        <>
          <button
            type="button"
            onClick={() => {
              startTransition(() => {
                setIds([1]);
              });
            }}
          >
            {results
              .map(({ data }) => {
                return data.title;
              })
              .join(" | ")}
          </button>
          <FocusOnCommit ids={ids} />
        </>
      );
    }

    const errors: unknown[] = [];

    const collect = (event: ErrorEvent) => {
      errors.push(event.error);
    };

    window.addEventListener("error", collect);
    const view = show(client, <Titles />);
    await sleep(20);
    later(1000);
    view.retry();

    await vi.waitFor(() => {
      expect(fn).toHaveBeenCalledWith(2, expect.anything());
    });
    window.removeEventListener("error", collect);

    expect(errors).toStrictEqual([]);
  });
});

function Copies({ children }: { readonly children: ReactNode }) {
  const [count, setCount] = useState(1);

  return (
    <>
      {count > 0 && children}
      {count > 1 && children}
      <button
        type="button"
        onClick={() => {
          setCount(count === 1 ? 2 : 0);
        }}
      >
        next
      </button>
    </>
  );
}

describe("a removed entry", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps its data on screen without refetching until the last component unmounts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const response = Promise.withResolvers<Todo>();

    const fn = vi.fn<(id: number) => Promise<Todo>>(async () => {
      return await response.promise;
    });

    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));

    function Title() {
      const { data, isFetching } = useQuery(todoQueries.detail(1));

      return <p>{`${data.title} fetching=${isFetching}`}</p>;
    }

    const view = show(
      client,
      <Copies>
        <Title />
      </Copies>
    );

    await sleep(20);
    void client.invalidate(todoQueries.detail(1));
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry fetching=truenext");
    });

    client.remove(todoQueries.detail(1));

    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry fetching=falsenext");
    });

    response.resolve(todo("Buy Milk"));
    later(60 * 1000);
    focus();
    window.dispatchEvent(new Event("online"));
    await client.invalidate();
    view.retry();
    await vi.waitFor(() => {
      expect(view.text()).toBe("Do Laundry fetching=falseDo Laundry fetching=falsenext");
    });
    await sleep(50);

    expect(fn).toHaveBeenCalledOnce();
    expect(client.get(todoQueries.detail(1))).toStrictEqual(todo("Do Laundry"));

    view.retry();

    await vi.waitFor(() => {
      expect(client.get(todoQueries.detail(1))).toBeUndefined();
    });
  });
});

describe("useQuery types", () => {
  it("infers select and rejects options that belong elsewhere", () => {
    const { todoQueries } = scripted(todo("Do Laundry"));

    const useTypeChecks = () => {
      const { data, confirmed } = useQuery({
        ...todoQueries.detail(1),
        select: (item) => {
          return item.title;
        },
      });

      expectTypeOf(data).toEqualTypeOf<string>();
      expectTypeOf(confirmed).toEqualTypeOf<Todo>();

      // @ts-expect-error gcTime belongs to the definition or the client
      useQuery({ ...todoQueries.detail(1), gcTime: 1000 });
      // @ts-expect-error useQueries elements take no gcTime either
      useQueries([{ ...todoQueries.detail(1), gcTime: 1000 }]);
      // @ts-expect-error useQuery takes an entry, not a definition
      useQuery(todoQueries.detail);
    };

    expectTypeOf(useTypeChecks).toBeFunction();
  });

  it("names the fn context, the definitions, the updater, and the results", () => {
    const todoQueries = defineQueries("todos", {
      detail: fetchTodo,
      pages: infinite({
        fn: async (_, { pageParam }) => {
          return await Promise.resolve([pageParam]);
        },
        initialPageParam: 0,
        getNextPageParam: ({ lastPageParam }) => {
          return lastPageParam + 1;
        },
      }),
    });

    const useTypeChecks = (client: QueryClient) => {
      client.set(todoQueries.detail, markDone);

      expectTypeOf(todoQueries.detail).toEqualTypeOf<QueryDefinition<Todo, number>>();
      expectTypeOf(todoQueries.pages).toEqualTypeOf<
        InfiniteQueryDefinition<InfiniteData<number[], number>>
      >();
      expectTypeOf(useQuery(todoQueries.detail(1))).toEqualTypeOf<QueryResult<Todo>>();
      expectTypeOf(useQuery(todoQueries.pages())).toEqualTypeOf<
        InfiniteQueryResult<InfiniteData<number[], number>>
      >();
    };

    expectTypeOf(useTypeChecks).toBeFunction();
  });
});
