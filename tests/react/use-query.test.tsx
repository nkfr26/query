import { Profiler, Suspense } from "react";
import type { ReactNode } from "react";
import { ErrorBoundary } from "react-error-boundary";
import type { FallbackProps } from "react-error-boundary";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

import { toAppError } from "../../examples/todos/errors.ts";
import { defineQueries, QueryProvider, useQueries, useQuery } from "../../src/index.ts";
import type { QueryClient, QueryEntry } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import type { TestClientOptions } from "../support/client.ts";
import { mount } from "../support/mount.tsx";
import { sleep } from "../support/sleep.ts";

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

function later(ms: number) {
  vi.setSystemTime(Date.now() + ms);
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

  it("listens only while a QueryProvider is mounted", async () => {
    const addEventListener = vi.spyOn(document, "addEventListener");
    vi.resetModules();
    const fresh = await import("../../src/index.ts");

    expect(addEventListener).not.toHaveBeenCalled();

    mount(
      <fresh.QueryProvider
        client={fresh.createQueryClient({ mutations: { toError: toAppError } })}
      />
    );
    await sleep(20);

    expect(addEventListener).toHaveBeenCalledWith(
      "visibilitychange",
      expect.any(Function),
      expect.anything()
    );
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
});
