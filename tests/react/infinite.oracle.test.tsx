// @vitest-environment happy-dom

/*
This oracle owns infinite queries as a component sees them: the pages and page params that
`useQuery` returns, `hasNextPage`, `error`, the pages `fn` is asked for, and when each
`fetchNextPage()` and `client.invalidate()` promise settles, while the server's pages change; and,
for several entries in one `useQueries`, which properties and which `fetchNextPage` each result
has. It owns `src/core/infinite.ts#infinite`, the parts of `src/react/use-base-query.ts` that give
a component `fetchNextPage` and `hasNextPage`, and the client's fetch of a page
(`src/core/query-client.ts#createQueryClient`).

```ts
const { data, fetchNextPage, hasNextPage } = useQuery(projectQueries.list());
await fetchNextPage(); // → one more page, at the param getNextPageParam gave
await client.invalidate(); // → every loaded page again, from initialPageParam, in order
fetchNextPage(); fetchNextPage(); // → one more page, not two, while a next page loads
// a fetch fails → the pages stay, error is set, and fetchNextPage() still resolves
```

What does `fetchNextPage()` do when the entry is being refetched, or is idle after a failed
invalidate? When a refetch is running, it waits for the refetch, then fetches the page after the
refetched ones; when that refetch fails, it stops without repeating the failed refetch. When the
entry is idle and still invalidated (after an earlier refetch failed), `fetchNextPage()` refetches
all loaded pages from `initialPageParam` first so pages before and after `invalidate` never mix
(F1), and then fetches the next page if that refetch succeeds.

Three parts decide each result. The sequence: one fetch at a time runs for the entry, either a
refetch of every loaded page from `initialPageParam` or a fetch of the next page, and an invalidate
ends the running one and starts a refetch. The pages: a refetch replaces all pages at once, and a
next page is appended; a failure keeps the pages and sets the error. The waiters: a
`fetchNextPage()` that finds a fetch running waits on it, and after a refetch that succeeded, or a
fetch that an invalidate replaced and that then succeeded, it goes on to the next page.

The laws, from SPEC.md, "無限スクロールのクエリ", and INVARIANTS.md:

- Pages. For every sequence, the pages are those that the latest successful refetch fetched, from
  `initialPageParam` with each next param from `getNextPageParam`, as many as were loaded or until
  `getNextPageParam` gives `null` or `undefined`, followed by each next page fetched since ("再取得す
  るときは1ページ目から順に取り、各ページで getNextPageParam を計算し直す"; F1).
- Fetches. For every `fetchNextPage()`, `fn` is asked for exactly the pages the sequence and the
  waiters say: nothing when there is no next page, nothing more while a next page loads, a refetch
  first when the entry is idle and invalidated (F1), the next page after a running or replaced
  refetch succeeds, and nothing after a failed refetch; the promise resolves when the last of those
  fetches ends ("取得中に fetchNextPage() を呼ぶと…"; "次のページの取得中に invalidate すると…";
  F1; F2 "失敗した再取得を繰り返さない").
- Failures. For every failed fetch, a page `fn` returned as `undefined` included, the pages stay,
  `error` is set to the thrown error (or an `Error` for `undefined`) until a fetch succeeds, and no
  promise rejects ("今のページを返し、error を付ける"; "fetchNextPage() の promise も reject しな
  い").
- `hasNextPage`. For every state, `hasNextPage` is whether `getNextPageParam` of the last page is
  neither `null` nor `undefined`, also in a component that reads no other property, from the step
  where it starts to read `hasNextPage` ("hasNextPage は false になり、fetchNextPage() は何も取得
  しない"; "再描画を減らす仕組み": "描画中に読まれたプロパティが変わったときだけ再描画する").
- Results. For every list of infinite entries in one `useQueries`, each result has exactly `data`,
  `confirmed`, `error`, `isFetching`, `fetchNextPage`, and `hasNextPage` and shows its own entry's
  pages, and its `fetchNextPage` fetches its own entry's next page, stays the same function while
  the entry stays in the list on the same client, and changes when the client changes ("無限スクロー
  ルのエントリでは fetchNextPage と hasNextPage も返す"; "React Compiler": "fetchNextPage はエント
  リとクライアントが変わるまで…同じになる").

How the oracle knows: the model steps the sequence, the pages, and the waiters through each action
and predicts what a component shows and which promises settled. The driver renders a component
with the real `useQuery` and an `fn` whose answers the history decides, one at a time in the order
they were asked for, from a server whose pages change between versions. Beside it, a second
component reads nothing until the history makes it read `hasNextPage`. For the results law, a
separate history changes the list of entries a component passes to `useQueries` or switches the
client, and `fn` answers each page at once.

Limits: the first page always loads; `staleTime` is Infinity, so no refetch starts on mount or
focus; `set` and mutations are not called; params are page numbers; in the single-entry laws the
client never changes.
*/

import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";
import { act, Suspense, useLayoutEffect } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

import { defineQueries, infinite, QueryProvider, useQueries, useQuery } from "../../src/index.ts";
import type { InfiniteData, InfiniteQueryEntry, QueryClient } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";

// ---------------------------------------------------------------------------------------------
// Histories

type Action =
  | { readonly kind: "fetch next page" }
  | { readonly kind: "invalidate" }
  | { readonly kind: "answer"; readonly result: "page" | "failure" | "undefined" }
  | { readonly kind: "server changes"; readonly total: number }
  | { readonly kind: "remove" }
  // clear(), then the page that the suspended component fetches arrives.
  | { readonly kind: "clear" }
  | { readonly kind: "read hasNextPage" };

type ActionOf<K extends Action["kind"]> = Extract<Action, { readonly kind: K }>;

interface History {
  readonly total: number;
  readonly end: null | undefined;
  readonly actions: readonly Action[];
}

const histories: fc.Arbitrary<History> = fc.record({
  total: fc.integer({ min: 1, max: 4 }),
  end: fc.constantFrom(null, undefined),
  actions: fc.array(
    fc.oneof(
      { weight: 3, arbitrary: fc.record({ kind: fc.constant("fetch next page" as const) }) },
      { weight: 2, arbitrary: fc.record({ kind: fc.constant("invalidate" as const) }) },
      {
        weight: 5,
        arbitrary: fc.record({
          kind: fc.constant("answer" as const),
          result: fc.constantFrom(
            "page" as const,
            "page" as const,
            "page" as const,
            "failure" as const,
            "undefined" as const
          ),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant("server changes" as const),
          total: fc.integer({ min: 1, max: 4 }),
        }),
      },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant("remove" as const) }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant("clear" as const) }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant("read hasNextPage" as const) }) }
    ),
    { maxLength: 14 }
  ),
});

// ---------------------------------------------------------------------------------------------
// The model

interface Page {
  readonly version: number;
  readonly param: number;
  readonly next: number | null | undefined;
}

type ShownError = "none" | "failed" | "undefined" | "other";

interface Shown {
  readonly pages: readonly (readonly [number, number])[];
  readonly pageParams: readonly number[];
  readonly hasNextPage: boolean;
  // hasNextPage in a second component that reads nothing else, null until it starts to read it.
  readonly status: boolean | null;
  readonly error: ShownError;
  readonly asked: readonly number[];
  readonly promises: readonly (readonly [number, string])[];
}

interface Expected {
  readonly steps: readonly Shown[];
  readonly reach: readonly string[];
}

interface Sequence {
  readonly kind: "refetch" | "next page";
  readonly count: number;
  readonly collected: Page[];
}

interface Waiter {
  readonly caller: number;
  readonly kind: "fetch next page" | "invalidate";
  // Whether an invalidate replaced the fetch it first waited on.
  readonly replaced: boolean;
}

function model(history: History): Expected {
  let version = 1;
  let { total } = history;
  let pages: Page[] = [];
  let error: ShownError = "none";
  let invalidated = false;
  let removed = false;
  let reading = false;
  // What the second component last rendered before it read hasNextPage: it renders again only
  // when clear() suspends it.
  let seen = false;
  let live: Sequence | undefined;
  let waiters: Waiter[] = [];

  const asked: {
    readonly param: number;
    readonly sequence: Sequence | undefined;
    answered: boolean;
  }[] = [];

  const promises = new Map<number, string>();
  const steps: Shown[] = [];
  const reach = new Set<string>();

  const pageAt = (param: number): Page => {
    return { version, param, next: param + 1 < total ? param + 1 : history.end };
  };

  // A replaced sequence's calls stay in `asked`: their answers come and are dropped.
  const ask = (param: number, sequence: Sequence) => {
    asked.push({ param, sequence, answered: false });
  };

  const hasNext = () => {
    return (pages.at(-1)?.next ?? null) !== null;
  };

  // The sequence: an invalidate or a fetch with none running starts one; a new one ends the old.
  const start = (kind: Sequence["kind"]): Sequence => {
    const sequence: Sequence = { kind, count: Math.max(pages.length, 1), collected: [] };

    if (live !== undefined) {
      waiters = waiters.map((waiter) => {
        return { ...waiter, replaced: true };
      });
    }

    live = sequence;
    ask(kind === "refetch" ? 0 : (pages.at(-1)?.next ?? 0), sequence);

    return sequence;
  };

  const fetchNextPage = (caller: number) => {
    if (live !== undefined) {
      reach.add(
        live.kind === "refetch" ? "next page during a refetch" : "next page during a next page"
      );
      waiters.push({ caller, kind: "fetch next page", replaced: false });

      return;
    }

    if (removed || !hasNext()) {
      reach.add(removed ? "fetchNextPage on a removed entry" : "no next page");
      promises.set(caller, "resolved");

      return;
    }

    if (invalidated) {
      reach.add("fetchNextPage on an invalidated idle entry");
    }

    start(invalidated ? "refetch" : "next page");
    waiters.push({ caller, kind: "fetch next page", replaced: false });
  };

  const settleWaiters = (succeeded: boolean, finished: Sequence) => {
    const done = waiters;
    waiters = [];

    for (const waiter of done) {
      if (waiter.kind === "invalidate") {
        promises.set(waiter.caller, "resolved");
      } else if (succeeded && (waiter.replaced || finished.kind === "refetch")) {
        // The waiters: after a refetch that succeeded, go on to the next page.
        fetchNextPage(waiter.caller);
      } else {
        if (!succeeded && finished.kind === "refetch") {
          reach.add("a refetch failed under fetchNextPage");
        }

        promises.set(waiter.caller, "resolved");
      }
    }
  };

  // remove and clear() end the running fetch: its waiters stop, and a fetchNextPage() waiting on it
  // finds the entry removed, or finds that clear() ran since it was called.
  const abandon = () => {
    live = undefined;

    for (const waiter of waiters) {
      promises.set(waiter.caller, "resolved");
    }

    waiters = [];
  };

  const finish = (sequence: Sequence, outcome: Page[] | "failed" | "undefined") => {
    live = undefined;

    if (outcome === "failed" || outcome === "undefined") {
      error = outcome;
    } else {
      pages = outcome;
      error = "none";
      invalidated = false;
    }

    settleWaiters(outcome !== "failed" && outcome !== "undefined", sequence);
  };

  // Setup: the first page loads.
  asked.push({ param: 0, sequence: undefined, answered: true });
  pages = [pageAt(0)];
  seen = hasNext();

  const show = (): Shown => {
    if (history.end === undefined && !hasNext()) {
      reach.add("getNextPageParam returns undefined");
    }

    return {
      pages: pages.map((page) => {
        return [page.version, page.param] as const;
      }),
      pageParams: pages.map((page) => {
        return page.param;
      }),
      hasNextPage: hasNext(),
      status: reading ? hasNext() : null,
      error,
      asked: asked.map((call) => {
        return call.param;
      }),
      promises: [...promises].toSorted((a, b) => {
        return a[0] - b[0];
      }),
    };
  };

  steps.push(show());

  const invalidate = (index: number) => {
    // A removed entry is skipped: no refetch, and the promise resolves at once.
    if (removed) {
      promises.set(index, "resolved");

      return;
    }

    promises.set(index, "pending");

    if (live?.kind === "next page") {
      reach.add("invalidate during a next page");
    }

    invalidated = true;
    start("refetch");
    waiters.push({ caller: index, kind: "invalidate", replaced: false });
  };

  const clear = () => {
    if (waiters.length > 0) {
      reach.add("cleared while a promise waits");
    }

    abandon();
    removed = false;
    error = "none";
    invalidated = false;
    // The component suspends and fetches the first page, which the driver answers.
    asked.push({ param: 0, sequence: undefined, answered: true });
    pages = [pageAt(0)];
    seen = hasNext();
  };

  const answer = (result: ActionOf<"answer">["result"]) => {
    const call = asked.find((candidate) => {
      return !candidate.answered;
    });

    if (call === undefined) {
      return;
    }

    call.answered = true;
    const { sequence } = call;

    if (
      sequence !== undefined &&
      sequence !== live &&
      sequence.kind === "refetch" &&
      result === "page"
    ) {
      reach.add("a replaced refetch's page arrives");
    }

    if (sequence === undefined || sequence !== live) {
      return;
    }

    if (result !== "page") {
      reach.add(result === "undefined" ? "a page is undefined" : "a fetch fails");
      finish(sequence, result === "undefined" ? "undefined" : "failed");

      return;
    }

    const page = pageAt(call.param);

    if (sequence.kind === "next page") {
      finish(sequence, [...pages, page]);

      return;
    }

    sequence.collected.push(page);

    if (
      sequence.collected.length < sequence.count &&
      page.next !== null &&
      page.next !== undefined
    ) {
      ask(page.next, sequence);

      return;
    }

    if (sequence.collected.length < pages.length) {
      reach.add("a refetch ends early");
    }

    finish(sequence, [...sequence.collected]);
  };

  for (const [index, action] of history.actions.entries()) {
    const before = hasNext();

    switch (action.kind) {
      case "fetch next page": {
        promises.set(index, "pending");
        fetchNextPage(index);
        break;
      }

      case "invalidate": {
        invalidate(index);
        break;
      }

      case "remove": {
        reach.add("removed");
        abandon();
        removed = true;
        error = "none";
        invalidated = false;
        break;
      }

      case "clear": {
        clear();
        break;
      }

      case "read hasNextPage": {
        if (!reading && seen !== hasNext()) {
          reach.add("a late read of hasNextPage finds it changed");
        }

        reading = true;
        break;
      }

      case "answer": {
        answer(action.result);
        break;
      }

      case "server changes": {
        version += 1;
        ({ total } = action);
        break;
      }

      default: {
        break;
      }
    }

    if (reading && before !== hasNext()) {
      reach.add("hasNextPage changes in a component that reads only it");
    }

    steps.push(show());
  }

  return { steps, reach: [...reach] };
}

// ---------------------------------------------------------------------------------------------
// The driver

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

interface Call {
  readonly param: number;
  readonly resolve: (page: Page | undefined) => void;
  readonly reject: (error: Error) => void;
  answered: boolean;
}

interface Latest {
  current:
    | {
        readonly pages: readonly (Page | undefined)[];
        readonly pageParams: readonly number[];
        readonly hasNextPage: boolean;
        readonly error: unknown;
        readonly fetchNextPage: () => Promise<void>;
      }
    | undefined;
}

async function flushMicrotasks(times = 30): Promise<void> {
  if (times > 0) {
    await Promise.resolve();
    await flushMicrotasks(times - 1);
  }
}

async function settle(): Promise<void> {
  await act(async () => {
    await flushMicrotasks();
  });
}

// A callback that returns nothing gets act's synchronous type, which returns void, but React
// returns a thenable for it too, and awaiting it flushes the work the callback scheduled.
async function syncAct(scope: () => void): Promise<void> {
  await act(() => {
    scope();

    return true;
  });
}

interface StatusRef {
  current: boolean | null;
}

function Projects({
  entry,
  latestRef,
}: {
  readonly entry: InfiniteQueryEntry<InfiniteData<Page | undefined, number>, undefined>;
  readonly latestRef: Latest;
}): ReactNode {
  const { data, hasNextPage, error, fetchNextPage, isFetching } = useQuery(entry);

  // The committed result: a ref may not change during render.
  useLayoutEffect(() => {
    latestRef.current = {
      pages: data.pages,
      pageParams: data.pageParams,
      hasNextPage,
      error,
      fetchNextPage,
    };
  });

  return (
    <p>{`${data.pages.length} ${String(hasNextPage)} ${String(error)} ${String(isFetching)}`}</p>
  );
}

function NextPageStatus({
  entry,
  reads,
  statusRef,
}: {
  readonly entry: InfiniteQueryEntry<InfiniteData<Page | undefined, number>, undefined>;
  readonly reads: boolean;
  readonly statusRef: StatusRef;
}): ReactNode {
  const result = useQuery(entry);
  const hasNextPage = reads ? result.hasNextPage : null;

  useLayoutEffect(() => {
    statusRef.current = hasNextPage;
  });

  return <p>{String(hasNextPage)}</p>;
}

function projectsOf(calls: Call[], namespace: string) {
  return defineQueries(namespace, {
    list: infinite({
      fn: async (_: undefined, { pageParam }) => {
        const { promise, resolve, reject } = Promise.withResolvers<Page | undefined>();
        calls.push({ param: pageParam, resolve, reject, answered: false });

        return await promise;
      },
      initialPageParam: 0,
      // Reads every field it gets: a wrong field sends the next fetch to page 99, which no
      // server page names.
      getNextPageParam: ({ lastPage, allPages, lastPageParam, allPageParams }) => {
        const consistent =
          lastPage !== undefined &&
          allPages.at(-1) === lastPage &&
          allPageParams.at(-1) === lastPageParam &&
          allPages.length === allPageParams.length &&
          lastPage.param === lastPageParam;

        return consistent ? lastPage.next : 99;
      },
    }),
  });
}

let runs = 0;

async function render(
  history: History,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  runs += 1;
  const calls: Call[] = [];
  const projects = projectsOf(calls, `oracle-infinite-${runs}`);
  const entry = projects.list();
  const client: QueryClient = createTestClient({ queries: { staleTime: Infinity } });
  const latestRef: Latest = { current: undefined };
  const statusRef: StatusRef = { current: null };
  const promises = new Map<number, string>();
  const thrown = new Set<Error>();
  const roots: Root[] = [];
  let version = 1;
  let { total } = history;
  let reads = false;

  const pageAt = (param: number): Page => {
    return { version, param, next: param + 1 < total ? param + 1 : history.end };
  };

  const errorKind = (value: unknown): ShownError => {
    if (value === undefined || value === null) {
      return "none";
    }

    if (value instanceof Error && thrown.has(value)) {
      return "failed";
    }

    if (value instanceof Error && value.message.includes("undefined")) {
      return "undefined";
    }

    return "other";
  };

  const track = async (index: number, promise: Promise<void>) => {
    promises.set(index, "pending");

    try {
      await promise;
      promises.set(index, "resolved");
    } catch {
      promises.set(index, "rejected");
    }
  };

  const show = () => {
    const shown = latestRef.current;

    observe("shown", {
      pages: (shown?.pages ?? []).map((page) => {
        return page === undefined ? null : [page.version, page.param];
      }),
      pageParams: shown?.pageParams ?? [],
      hasNextPage: shown?.hasNextPage ?? false,
      status: statusRef.current,
      error: errorKind(shown?.error),
      asked: calls.map((call) => {
        return call.param;
      }),
      promises: [...promises].toSorted((a, b) => {
        return a[0] - b[0];
      }),
    });
  };

  try {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    const paint = () => {
      root.render(
        <QueryProvider client={client}>
          <Suspense fallback={null}>
            <Projects entry={entry} latestRef={latestRef} />
            <NextPageStatus entry={entry} reads={reads} statusRef={statusRef} />
          </Suspense>
        </QueryProvider>
      );
    };

    await act(async () => {
      paint();
      await flushMicrotasks();
    });

    const [first] = calls;

    if (first !== undefined) {
      first.answered = true;
      first.resolve(pageAt(first.param));
    }

    await settle();
    show();

    await inOrder(history.actions.entries(), async ([index, action]) => {
      switch (action.kind) {
        case "fetch next page": {
          const shown = latestRef.current;

          if (shown !== undefined) {
            void track(index, shown.fetchNextPage());
          }

          break;
        }

        case "invalidate": {
          await syncAct(() => {
            void track(index, client.invalidate(entry));
          });
          break;
        }

        case "answer": {
          const call = calls.find((candidate) => {
            return !candidate.answered;
          });

          if (call !== undefined) {
            call.answered = true;

            if (action.result === "page") {
              call.resolve(pageAt(call.param));
            } else if (action.result === "undefined") {
              call.resolve(undefined);
            } else {
              const failure = new Error(`page ${call.param} failed`);
              thrown.add(failure);
              call.reject(failure);
            }
          }

          break;
        }

        case "server changes": {
          version += 1;
          ({ total } = action);
          break;
        }

        case "remove": {
          await syncAct(() => {
            client.remove(entry);
          });
          break;
        }

        case "read hasNextPage": {
          if (!reads) {
            reads = true;
            await syncAct(paint);
          }

          break;
        }

        case "clear": {
          await syncAct(() => {
            client.clear();
          });
          await settle();
          const last = calls.at(-1);

          if (last !== undefined && !last.answered) {
            last.answered = true;
            last.resolve(pageAt(last.param));
          }

          break;
        }

        default: {
          break;
        }
      }

      await settle();
      show();
    });
  } catch (error) {
    observe("crash", String(error));
  } finally {
    await inOrder(roots.values(), async (root) => {
      await syncAct(() => {
        root.unmount();
      });
    });

    document.body.replaceChildren();
    client.clear();
  }
}

// Production can throw while the definition is built, before the component renders.
async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  try {
    await render(history, observe);
  } catch (error) {
    observe("crash", String(error));
  }
}

// ---------------------------------------------------------------------------------------------
// The checks

const PAGES = "pages";
const FETCHES = "fetches";
const FAILURES = "failures";
const HAS_NEXT_PAGE = "hasNextPage";

function isShown(value: unknown): value is Shown {
  return typeof value === "object" && value !== null;
}

function shownSteps(observations: readonly Observation[]): Shown[] {
  return observations.flatMap((observation) => {
    return observation.checkpoint === "shown" && isShown(observation.value)
      ? [observation.value]
      : [];
  });
}

function crashed(observations: readonly Observation[], law: string): Verdict | undefined {
  const crash = observations.find((observation) => {
    return observation.checkpoint === "crash";
  });

  return crash === undefined
    ? undefined
    : violation("crash", "production threw", law, { actual: crash.value, expected: undefined });
}

function compare(law: string, keys: readonly (keyof Shown)[]) {
  return (_: History, observations: readonly Observation[], expected: Expected): Verdict => {
    const crash = crashed(observations, law);

    if (crash !== undefined) {
      return crash;
    }

    const actual = shownSteps(observations);

    for (const [index, owed] of expected.steps.entries()) {
      for (const key of keys) {
        const verdict = differs(
          "shown",
          law,
          actual[index]?.[key],
          owed[key],
          `${key} after ${index === 0 ? "the first page" : `action ${index - 1}`}`
        );

        if (verdict !== undefined) {
          return verdict;
        }
      }
    }

    return pass;
  };
}

function checkFailures(
  _: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const crash = crashed(observations, FAILURES);

  if (crash !== undefined) {
    return crash;
  }

  const actual = shownSteps(observations);

  for (const [index, owed] of expected.steps.entries()) {
    const step = actual[index];

    const rejected =
      step?.promises.filter(([, outcome]) => {
        return outcome === "rejected";
      }) ?? [];

    const verdict =
      differs("shown", FAILURES, rejected, [], `a promise rejected after action ${index - 1}`) ??
      differs("shown", FAILURES, step?.pages, owed.pages, `pages after action ${index - 1}`) ??
      differs("shown", FAILURES, step?.error, owed.error, `error after action ${index - 1}`);

    if (verdict !== undefined) {
      return verdict;
    }
  }

  return pass;
}

// ---------------------------------------------------------------------------------------------
// Reach

const STATES = [
  "next page during a next page",
  "next page during a refetch",
  "invalidate during a next page",
  "a refetch failed under fetchNextPage",
  "fetchNextPage on an invalidated idle entry",
  "a refetch ends early",
  "no next page",
  "getNextPageParam returns undefined",
  "a fetch fails",
  "a page is undefined",
  "a replaced refetch's page arrives",
  "removed",
  "fetchNextPage on a removed entry",
  "cleared while a promise waits",
  "a late read of hasNextPage finds it changed",
  "hasNextPage changes in a component that reads only it",
] as const;

const answerPage = { kind: "answer", result: "page" } as const;
const next = { kind: "fetch next page" } as const;

const constructed = [
  {
    name: "two fetchNextPage calls during one next page",
    enters: ["next page during a next page"],
    build: (history: History): History => {
      return { ...history, total: 4, actions: [next, next, answerPage] };
    },
  },
  {
    name: "fetchNextPage during a refetch",
    enters: ["next page during a refetch"],
    build: (history: History): History => {
      return {
        ...history,
        total: 4,
        actions: [
          next,
          answerPage,
          { kind: "invalidate" },
          next,
          answerPage,
          answerPage,
          answerPage,
        ],
      };
    },
  },
  {
    name: "an invalidate during a next page",
    enters: ["invalidate during a next page"],
    build: (history: History): History => {
      return {
        ...history,
        total: 4,
        actions: [
          next,
          { kind: "server changes", total: 4 },
          { kind: "invalidate" },
          answerPage,
          answerPage,
          answerPage,
        ],
      };
    },
  },
  {
    name: "an invalidate during a next page, and the refetch fails",
    enters: ["a refetch failed under fetchNextPage"],
    build: (history: History): History => {
      return {
        ...history,
        total: 4,
        actions: [
          next,
          { kind: "invalidate" },
          answerPage,
          { kind: "answer", result: "failure" },
          answerPage,
        ],
      };
    },
  },
  {
    name: "fetchNextPage after a failed invalidate refetches first",
    enters: ["fetchNextPage on an invalidated idle entry"],
    build: (history: History): History => {
      return {
        ...history,
        total: 4,
        actions: [
          { kind: "invalidate" },
          { kind: "answer", result: "failure" },
          next,
          answerPage,
          answerPage,
        ],
      };
    },
  },
  {
    name: "the server loses pages before a refetch",
    enters: ["a refetch ends early"],
    build: (history: History): History => {
      return {
        ...history,
        total: 4,
        actions: [
          next,
          answerPage,
          next,
          answerPage,
          { kind: "server changes", total: 2 },
          { kind: "invalidate" },
          answerPage,
          answerPage,
        ],
      };
    },
  },
  {
    name: "fetchNextPage on the last page",
    enters: ["no next page"],
    build: (history: History): History => {
      return { ...history, total: 1, actions: [next] };
    },
  },
  {
    name: "getNextPageParam returns undefined on the last page",
    enters: ["getNextPageParam returns undefined"],
    build: (history: History): History => {
      return { ...history, total: 2, end: undefined, actions: [next, answerPage, next] };
    },
  },
  {
    name: "a next page fails, then loads",
    enters: ["a fetch fails"],
    build: (history: History): History => {
      return {
        ...history,
        total: 3,
        actions: [next, { kind: "answer", result: "failure" }, next, answerPage],
      };
    },
  },
  {
    name: "a next page comes back undefined",
    enters: ["a page is undefined"],
    build: (history: History): History => {
      return { ...history, total: 3, actions: [next, { kind: "answer", result: "undefined" }] };
    },
  },
  {
    name: "a refetch replaced halfway, whose page then arrives",
    enters: ["a replaced refetch's page arrives"],
    build: (history: History): History => {
      return {
        ...history,
        total: 4,
        // Three pages; a refetch gets page 0 and is replaced while it waits for page 1, which then
        // arrives: the replaced refetch must not go on to page 2.
        actions: [
          next,
          answerPage,
          next,
          answerPage,
          { kind: "invalidate" },
          answerPage,
          { kind: "invalidate" },
          answerPage,
          answerPage,
          answerPage,
          answerPage,
        ],
      };
    },
  },
  {
    name: "remove, then fetchNextPage and invalidate",
    enters: ["removed", "fetchNextPage on a removed entry"],
    build: (history: History): History => {
      return {
        ...history,
        total: 4,
        actions: [next, { kind: "remove" }, answerPage, next, { kind: "invalidate" }],
      };
    },
  },
  {
    name: "clear() while fetchNextPage waits",
    enters: ["cleared while a promise waits"],
    build: (history: History): History => {
      return {
        ...history,
        total: 4,
        actions: [next, { kind: "clear" }, answerPage, next, answerPage],
      };
    },
  },
  {
    name: "a component starts to read hasNextPage after the last page loads",
    enters: ["a late read of hasNextPage finds it changed"],
    build: (history: History): History => {
      return { ...history, total: 2, actions: [next, answerPage, { kind: "read hasNextPage" }] };
    },
  },
  {
    name: "the last page loads in a component that reads only hasNextPage",
    enters: ["hasNextPage changes in a component that reads only it"],
    build: (history: History): History => {
      return { ...history, total: 2, actions: [{ kind: "read hasNextPage" }, next, answerPage] };
    },
  },
] as const;

function historiesFor() {
  return { arbitrary: histories, states: STATES, runs: 40, fixedSeeds: [20_261_210], constructed };
}

function corruptStep(
  trace: readonly Observation[],
  index: number,
  key: string,
  value: unknown
): readonly Observation[] {
  let seen = -1;

  return trace.map((observation) => {
    if (observation.checkpoint !== "shown") {
      return observation;
    }

    seen += 1;

    return seen === index && isShown(observation.value)
      ? { ...observation, value: { ...observation.value, [key]: value } }
      : observation;
  });
}

// ---------------------------------------------------------------------------------------------
// The properties

oracleProperty({
  id: "infinite/pages",
  law: {
    statement:
      "For every sequence, the pages a component shows are those the latest successful refetch fetched, from initialPageParam with each next param from getNextPageParam, as many as were loaded or until getNextPageParam gives null or undefined, followed by each next page fetched since; pageParams holds each page's param.",
    authority:
      'SPEC.md, "無限スクロールのクエリ": "データの形は { pages, pageParams } にする。再取得するときは1ページ目から順に取り、各ページで getNextPageParam を計算し直す"; INVARIANTS.md F1.',
    limits: "Page params are page numbers; at most four pages.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: compare(PAGES, ["pages", "pageParams"]),
  calibrations: [
    {
      name: "a refetch keeps a page from before the invalidate",
      law: PAGES,
      history: { constructed: "an invalidate during a next page" },
      corrupt: (trace) => {
        return corruptStep(trace, 6, "pages", [
          [2, 0],
          [1, 1],
        ]);
      },
    },
  ],
  owns: [
    "src/core/infinite.ts#infinite",
    "src/core/infinite.ts#isPageParam",
    "src/core/query-client.ts#createQueryClient",
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#behaviorOf",
    "src/react/use-base-query.ts#nextPagesOf",
    "src/react/use-base-query.ts#useNextPages",
    "src/react/use-base-query.ts#createResult",
    "src/react/use-base-query.ts#trackResult",
  ],
});

oracleProperty({
  id: "infinite/fetches",
  law: {
    statement:
      "For every fetchNextPage(), fn is asked for nothing when there is no next page, nothing more while a next page loads, a refetch from initialPageParam first when the entry is idle and invalidated (F1), the next page after a running or replaced refetch succeeds, and nothing after a failed refetch; each promise resolves when the last of those fetches ends.",
    authority:
      'SPEC.md, "無限スクロールのクエリ": "取得中に fetchNextPage() を呼ぶと、その取得が終わってから次のページを取る…実行中の取得が次のページの取得なら、それを待つだけ" and "次のページの取得中に invalidate すると、中断して1ページ目から再取得し、続けて次のページを取る。fetchNextPage() の promise は、次のページが届いた時点で解決する"; INVARIANTS.md F1 ("invalidate か clear() の前と後で混ざらない") and F2 ("失敗した再取得を繰り返さない").',
    limits: "One component calls fetchNextPage().",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: compare(FETCHES, ["asked", "promises"]),
  calibrations: [
    {
      name: "a second click fetches a second page",
      law: FETCHES,
      history: { constructed: "two fetchNextPage calls during one next page" },
      corrupt: (trace) => {
        return corruptStep(trace, 2, "asked", [0, 1, 2]);
      },
    },
  ],
  owns: [
    "src/core/infinite.ts#infinite",
    "src/core/infinite.ts#isPageParam",
    "src/core/query-client.ts#createQueryClient",
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#behaviorOf",
    "src/react/use-base-query.ts#nextPagesOf",
    "src/react/use-base-query.ts#useNextPages",
    "src/react/use-base-query.ts#createResult",
    "src/react/use-base-query.ts#trackResult",
  ],
});

oracleProperty({
  id: "infinite/failures",
  law: {
    statement:
      "For every failed fetch, a page that fn returned as undefined included, the pages stay, error is set to the thrown error (or an Error for undefined) until a fetch succeeds, and no fetchNextPage() or invalidate promise rejects.",
    authority:
      'SPEC.md, "無限スクロールのクエリ": "次のページの取得に失敗しても…今のページを返し、error を付ける" and "fetchNextPage() の promise も reject しない"; "取得": "fn が undefined を返したら、失敗として扱う".',
    limits: "The first page always loads, so a failure never reaches an Error Boundary here.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkFailures,
  calibrations: [
    {
      name: "a failure clears the error at once",
      law: FAILURES,
      history: { constructed: "a next page fails, then loads" },
      corrupt: (trace) => {
        return corruptStep(trace, 2, "error", "none");
      },
    },
  ],
  owns: [
    "src/core/infinite.ts#infinite",
    "src/core/infinite.ts#isPageParam",
    "src/core/query-client.ts#createQueryClient",
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#behaviorOf",
    "src/react/use-base-query.ts#nextPagesOf",
    "src/react/use-base-query.ts#useNextPages",
    "src/react/use-base-query.ts#createResult",
    "src/react/use-base-query.ts#trackResult",
  ],
});

oracleProperty({
  id: "infinite/has-next-page",
  law: {
    statement:
      "For every state, hasNextPage is whether getNextPageParam of the last page is neither null nor undefined, also in a component that reads no other property, from the step where it starts to read hasNextPage.",
    authority:
      'SPEC.md, "無限スクロールのクエリ": "getNextPageParam が undefined か null を返すと、次のページはないとみなす。TanStack と同じく、hasNextPage は false になり、fetchNextPage() は何も取得しない"; "再描画を減らす仕組み": "描画中に読まれたプロパティが変わったときだけ再描画する" and "それまで読んでいなかったプロパティを読み始めた描画は…その描画をコミットした直後に、そのプロパティの最新の値を…届け直す".',
    limits: "Page params are page numbers; at most four pages.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: compare(HAS_NEXT_PAGE, ["hasNextPage", "status"]),
  calibrations: [
    {
      name: "the last page still has a next page",
      law: HAS_NEXT_PAGE,
      history: { constructed: "fetchNextPage on the last page" },
      corrupt: (trace) => {
        return corruptStep(trace, 1, "hasNextPage", true);
      },
    },
    {
      name: "a late read shows hasNextPage from before the last page",
      law: HAS_NEXT_PAGE,
      history: { constructed: "a component starts to read hasNextPage after the last page loads" },
      corrupt: (trace) => {
        return corruptStep(trace, 3, "status", true);
      },
    },
  ],
  owns: [
    "src/core/infinite.ts#infinite",
    "src/core/infinite.ts#isPageParam",
    "src/core/query-client.ts#createQueryClient",
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#behaviorOf",
    "src/react/use-base-query.ts#nextPagesOf",
    "src/react/use-base-query.ts#useNextPages",
    "src/react/use-base-query.ts#createResult",
    "src/react/use-base-query.ts#trackResult",
  ],
});

// ---------------------------------------------------------------------------------------------
// Several entries in one useQueries

type Name = "a" | "b" | "c";

type ListAction =
  | { readonly kind: "show"; readonly names: readonly Name[] }
  | { readonly kind: "fetch next page"; readonly name: Name }
  | { readonly kind: "switch client" };

interface ListHistory {
  readonly actions: readonly ListAction[];
}

const NAMES = ["a", "b", "c"] as const;
const PAGE_COUNT = 3;
const RESULT_KEYS = ["confirmed", "data", "error", "fetchNextPage", "hasNextPage", "isFetching"];

const listHistories: fc.Arbitrary<ListHistory> = fc.record({
  actions: fc.array(
    fc.oneof(
      {
        weight: 3,
        arbitrary: fc.record({
          kind: fc.constant("show" as const),
          names: fc.uniqueArray(fc.constantFrom(...NAMES), { minLength: 1, maxLength: 3 }),
        }),
      },
      {
        weight: 3,
        arbitrary: fc.record({
          kind: fc.constant("fetch next page" as const),
          name: fc.constantFrom(...NAMES),
        }),
      },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant("switch client" as const) }) }
    ),
    { maxLength: 10 }
  ),
});

interface ListResult {
  readonly name: Name;
  readonly pages: readonly string[];
  readonly hasNextPage: boolean;
  readonly keys: readonly string[];
  // Whether fetchNextPage is the function the previous step showed for this entry, null when the
  // previous step did not show the entry.
  readonly same: boolean | null;
}

interface ListExpected {
  readonly steps: readonly (readonly ListResult[])[];
  readonly reach: readonly string[];
}

function listModel(history: ListHistory): ListExpected {
  let names: readonly Name[] = ["a"];
  let previous: readonly Name[] = [];
  let loaded = new Map<Name, number>([["a", 1]]);
  let switched = false;
  const steps: ListResult[][] = [];
  const reach = new Set<string>();

  const show = () => {
    steps.push(
      names.map((name) => {
        const count = loaded.get(name) ?? 0;

        return {
          name,
          pages: Array.from({ length: count }, (_, param) => {
            return `${name}${param}`;
          }),
          hasNextPage: count < PAGE_COUNT,
          keys: RESULT_KEYS,
          same: previous.includes(name) ? !switched : null,
        };
      })
    );
    previous = names;
    switched = false;
  };

  show();

  const change = (chosen: readonly Name[]) => {
    const kept = chosen.filter((name) => {
      return names.includes(name);
    });

    const order = names.filter((name) => {
      return kept.includes(name);
    });

    if (kept.length < chosen.length) {
      reach.add("an entry joins the list");
    }

    if (kept.length > 0 && chosen.join(",") !== names.join(",")) {
      reach.add("an entry stays while the list changes");
    }

    if (kept.join(",") !== order.join(",")) {
      reach.add("kept entries change order");
    }

    for (const name of chosen) {
      loaded.set(name, loaded.get(name) ?? 1);
    }

    names = chosen;
  };

  const fetchNextPage = (name: Name) => {
    if (!names.includes(name)) {
      return;
    }

    const count = loaded.get(name) ?? 0;

    if (names.indexOf(name) > 0) {
      reach.add("fetchNextPage of an entry after the first");
    }

    loaded.set(name, Math.min(count + 1, PAGE_COUNT));
  };

  for (const action of history.actions) {
    if (action.kind === "show") {
      change(action.names);
    } else if (action.kind === "switch client") {
      reach.add("the client changes");
      loaded = new Map(
        names.map((name) => {
          return [name, 1] as const;
        })
      );
      switched = true;
    } else {
      fetchNextPage(action.name);
    }

    show();
  }

  return { steps, reach: [...reach] };
}

interface ListPage {
  readonly name: Name;
  readonly param: number;
}

interface ListShown {
  readonly pages: readonly string[];
  readonly hasNextPage: boolean;
  readonly keys: readonly string[];
  readonly fetchNextPage: () => Promise<void>;
}

interface ListRef {
  current: readonly ListShown[];
}

function listsOf(namespace: string) {
  return defineQueries(namespace, {
    list: infinite({
      fn: async (name: Name, { pageParam }) => {
        return await Promise.resolve<ListPage>({ name, param: pageParam });
      },
      initialPageParam: 0,
      getNextPageParam: ({ lastPageParam }) => {
        return lastPageParam + 1 < PAGE_COUNT ? lastPageParam + 1 : null;
      },
    }),
  });
}

function Lists({
  list,
  names,
  listRef,
}: {
  readonly list: (name: Name) => InfiniteQueryEntry<InfiniteData<ListPage, number>, Name>;
  readonly names: readonly Name[];
  readonly listRef: ListRef;
}): ReactNode {
  const results = useQueries(names.map(list));

  const shown = results.map((result) => {
    return {
      pages: result.data.pages.map((page) => {
        return `${page.name}${page.param}`;
      }),
      hasNextPage: result.hasNextPage,
      keys: Object.keys(result).toSorted(),
      fetchNextPage: result.fetchNextPage,
    };
  });

  useLayoutEffect(() => {
    listRef.current = shown;
  });

  return (
    <p>
      {shown
        .map(({ pages }) => {
          return pages.length;
        })
        .join(" ")}
    </p>
  );
}

async function driveLists(
  history: ListHistory,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  runs += 1;
  const lists = listsOf(`oracle-infinite-lists-${runs}`);
  const clients: QueryClient[] = [];

  const nextClient = (): QueryClient => {
    const created = createTestClient({ queries: { staleTime: Infinity } });
    clients.push(created);

    return created;
  };

  let client = nextClient();
  const listRef: ListRef = { current: [] };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let names: readonly Name[] = ["a"];
  let functions = new Map<Name, () => Promise<void>>();

  const list = (name: Name) => {
    return lists.list(name);
  };

  const paint = async () => {
    await act(async () => {
      root.render(
        <QueryProvider client={client}>
          <Suspense fallback={null}>
            <Lists list={list} names={names} listRef={listRef} />
          </Suspense>
        </QueryProvider>
      );
      await flushMicrotasks();
    });
    await settle();
  };

  const show = () => {
    const shown = names.map((name, index) => {
      return [name, listRef.current[index]] as const;
    });

    observe(
      "results",
      shown.map(([name, result]) => {
        const before = functions.get(name);

        return result === undefined
          ? null
          : {
              name,
              pages: result.pages,
              hasNextPage: result.hasNextPage,
              keys: result.keys,
              same: before === undefined ? null : before === result.fetchNextPage,
            };
      })
    );

    functions = new Map(
      shown.flatMap(([name, result]) => {
        return result === undefined ? [] : [[name, result.fetchNextPage] as const];
      })
    );
  };

  try {
    await paint();
    show();

    await inOrder(history.actions.values(), async (action) => {
      if (action.kind === "show") {
        ({ names } = action);
        await paint();
      } else if (action.kind === "switch client") {
        client = nextClient();
        await paint();
      } else {
        const result = listRef.current[names.indexOf(action.name)];

        if (result !== undefined && names.includes(action.name)) {
          await act(async () => {
            await result.fetchNextPage();
          });
          await settle();
        }
      }

      show();
    });
  } catch (error) {
    observe("crash", String(error));
  } finally {
    await syncAct(() => {
      root.unmount();
    });
    document.body.replaceChildren();

    for (const created of clients) {
      created.clear();
    }
  }
}

const RESULTS = "results";

function isListResult(value: unknown): value is ListResult {
  return typeof value === "object" && value !== null;
}

function checkResults(
  _: ListHistory,
  observations: readonly Observation[],
  expected: ListExpected
): Verdict {
  const crash = crashed(observations, RESULTS);

  if (crash !== undefined) {
    return crash;
  }

  const actual = observations.flatMap((observation) => {
    return observation.checkpoint === "results" ? [observation.value] : [];
  });

  for (const [index, owed] of expected.steps.entries()) {
    const verdict = differs(
      "results",
      RESULTS,
      actual[index],
      owed,
      `results after ${index === 0 ? "the first render" : `action ${index - 1}`}`
    );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  return pass;
}

const LIST_STATES = [
  "an entry joins the list",
  "an entry stays while the list changes",
  "kept entries change order",
  "fetchNextPage of an entry after the first",
  "the client changes",
] as const;

const listConstructed = [
  {
    name: "a second entry joins, and each fetches a next page",
    enters: [
      "an entry joins the list",
      "an entry stays while the list changes",
      "fetchNextPage of an entry after the first",
    ],
    build: (history: ListHistory): ListHistory => {
      return {
        ...history,
        actions: [
          { kind: "show", names: ["a", "b"] },
          { kind: "fetch next page", name: "b" },
          { kind: "fetch next page", name: "a" },
        ],
      };
    },
  },
  {
    name: "two entries swap places",
    enters: ["kept entries change order"],
    build: (history: ListHistory): ListHistory => {
      return {
        ...history,
        actions: [
          { kind: "show", names: ["a", "b"] },
          { kind: "show", names: ["b", "a"] },
          { kind: "fetch next page", name: "a" },
        ],
      };
    },
  },
  {
    name: "switching the client replaces fetchNextPage and fetches on the new client",
    enters: ["the client changes"],
    build: (history: ListHistory): ListHistory => {
      return {
        ...history,
        actions: [
          { kind: "show", names: ["a", "b"] },
          { kind: "fetch next page", name: "a" },
          { kind: "switch client" },
          { kind: "fetch next page", name: "a" },
        ],
      };
    },
  },
] as const;

oracleProperty({
  id: "infinite/results",
  law: {
    statement:
      "For every list of infinite entries that a component passes to useQueries, each result has exactly data, confirmed, error, isFetching, fetchNextPage, and hasNextPage as its own enumerable properties and shows the pages of its own entry, its fetchNextPage() fetches the next page of its own entry, and fetchNextPage stays the same function in each step that keeps its entry in the list on the same client and changes when the client changes.",
    authority:
      'SPEC.md, "クエリのエラー": "useQuery は { data, confirmed, error, isFetching } を返す。無限スクロールのエントリでは fetchNextPage と hasNextPage も返す"; "無限スクロールのクエリ": "フックとクライアントのメソッドは、useQuery、client.query、useQueries を普通のクエリと共通にする"; "React Compiler": "fetchNextPage と…は、同じ関数を返し続ける。fetchNextPage はエントリとクライアントが変わるまで…同じになる".',
    limits:
      "Three pages per entry, each answered at once; an entry that leaves the list keeps its pages in the cache.",
  },
  histories: {
    arbitrary: listHistories,
    states: LIST_STATES,
    runs: 30,
    fixedSeeds: [20_261_211],
    constructed: listConstructed,
  },
  model: listModel,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: driveLists,
  check: checkResults,
  calibrations: [
    {
      name: "a list change gives a kept entry a new fetchNextPage",
      law: RESULTS,
      history: { constructed: "a second entry joins, and each fetches a next page" },
      corrupt: (trace) => {
        let seen = -1;

        return trace.map((observation) => {
          if (observation.checkpoint !== "results") {
            return observation;
          }

          seen += 1;

          return seen === 1 && Array.isArray(observation.value)
            ? {
                ...observation,
                value: observation.value.map((result: unknown, index) => {
                  return index === 0 && isListResult(result) ? { ...result, same: false } : result;
                }),
              }
            : observation;
        });
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#behaviorOf",
    "src/react/use-base-query.ts#nextPagesOf",
    "src/react/use-base-query.ts#useNextPages",
    "src/react/use-base-query.ts#createResult",
    "src/react/use-base-query.ts#trackResult",
  ],
});
