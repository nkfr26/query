import { setTimeout as sleep } from "node:timers/promises";

import { startTransition, Suspense, useLayoutEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { defineQueries, QueryProvider, useQueries, useQuery } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { mount } from "../support/mount.tsx";

interface Todo {
  id: number;
  title: string;
  done: boolean;
}

function todo(title: string): Todo {
  return { id: 1, title, done: false };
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

describe("useQuery edge cases outside oracle limits", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("refetches on a focus that comes while an entry leaves useQueries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    const fn = vi.fn<(id: number) => Promise<Todo>>(async () => {
      await sleep(5);

      return todo("Buy Milk");
    });

    const todoQueries = defineQueries("todos", { detail: fn });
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

    const container = mount(
      <QueryProvider client={client}>
        <Suspense fallback={<p>loading</p>}>
          <Titles />
        </Suspense>
      </QueryProvider>
    );

    await sleep(20);
    vi.setSystemTime(Date.now() + 1000);
    container.querySelector("button")?.click();

    await vi.waitFor(() => {
      expect(fn).toHaveBeenCalledWith(2, expect.anything());
    });
    window.removeEventListener("error", collect);

    expect(errors).toStrictEqual([]);
  });

  it("treats staleTime NaN as 0 on focus refetch in useQuery", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    const fn = vi.fn<(id: number) => Promise<Todo>>(async () => {
      await sleep(5);

      return todo("Buy Milk");
    });

    const todoQueries = defineQueries("todos", { detail: fn });
    const client = createTestClient();
    client.set(todoQueries.detail(1), todo("Do Laundry"));

    function Title() {
      const { data } = useQuery({ ...todoQueries.detail(1), staleTime: Number.NaN });

      return <p>{data.title}</p>;
    }

    const container = mount(
      <QueryProvider client={client}>
        <Suspense fallback={<p>loading</p>}>
          <Title />
        </Suspense>
      </QueryProvider>
    );

    await sleep(20);
    vi.setSystemTime(Date.now() + 1000);
    focus();

    await vi.waitFor(() => {
      expect(container.textContent).toBe("Buy Milk");
    });
    expect(fn).toHaveBeenCalledOnce();
  });

  it("never shows an earlier useQueries entry that a later entry's fn removes before its first await", async () => {
    const fresh = Promise.withResolvers<Todo>();

    const queries = defineQueries("todos", {
      first: async () => {
        return await fresh.promise;
      },
      second: async (_: undefined, { client: queryClient }) => {
        queryClient.remove(queries.first());
        queryClient.set(queries.second(), todo("Second"));

        return await Promise.resolve(todo("Second"));
      },
    });

    const client = createTestClient();
    client.set(queries.first(), todo("Stale"));
    const commits: string[] = [];

    function Pair() {
      const [a, b] = useQueries([queries.first(), queries.second()]);
      const text = `${a.data.title} / ${b.data.title}`;

      useLayoutEffect(() => {
        commits.push(text);
      });

      return <p>{text}</p>;
    }

    // StrictMode renders twice, and the second render reads the cache after the removal.
    const container = mount(
      <QueryProvider client={client}>
        <Suspense fallback={<p>loading</p>}>
          <Pair />
        </Suspense>
      </QueryProvider>,
      { strict: false }
    );

    fresh.resolve(todo("Fresh"));

    await vi.waitFor(() => {
      expect(container.textContent).toBe("Fresh / Second");
    });
    expect(commits).toStrictEqual(["Fresh / Second"]);
  });
});
