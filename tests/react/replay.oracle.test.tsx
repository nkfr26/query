// @vitest-environment happy-dom

/*
This oracle owns what a component shows when React renders it in a transition while the cache
changes: a component or sibling group that mounts inside `startTransition` commits only with data
for each of its entries, never commits the Suspense fallback or data the cache lost before commit,
and ends showing what the cache holds. It owns `src/react/use-base-query.ts#useRendered` and
`src/react/use-base-query.ts#usePresent`.

```tsx
startTransition(() => { setShown(true); }); // <Detail /> calls useQuery(itemQueries.item(1))
// → the page stays as it was until item 1 has data, then <Detail /> commits with that data
// the fetch ends, then client.clear(), before React renders again → it waits for a new fetch
// useQueries([itemQueries.item(1), itemQueries.item(2)]) → every commit has data for both
// <Single 2 /><Single 1 /> under one <Suspense>, item 2 is removed while React waits on item 1
// → React does not commit the deleted value or show the fallback; it fetches item 2 first
// item 2's fn sets item 1 before its first await → item 1 shows that data, and is not fetched again
// item 2's fn removes item 1 before its first await → item 1 is fetched again
```

Why can a render find no data right after `use` returned, or commit deleted data? When a render in
a transition suspends, React waits one task, and if the promise has settled by then, it renders the
component again from the start with the promises it saw before: a `use` call at the same position
returns the earlier promise's value, whatever promise the component passes now. If the cache lost
the entry's data in that task, the entry has no data although `use` returned. And if a sibling
component (or another entry in `useQueries`) already rendered with cached data before the suspended
entry, and that data is removed while React waits, committing the transition would commit the
deleted data and then flash the Suspense fallback unless React re-renders before committing.

Three parts make up the case. The wait: the task between the render that suspends and the render
React starts again, in which fetches end and the app changes the cache. The cache: each entry's data
and its running fetch. The renders: `useQuery` and `useQueries` start a fetch for every entry they
find without data and without a running fetch, in the entries' order, while siblings render in tree
order and stop at the first sibling without data; starting a fetch runs its `fn` up to its first
await, which can write another entry; a commit happens only when every entry has data in the cache,
without showing the Suspense fallback, and right after the commit the component catches up with the
cache.

The laws, from SPEC.md, "データを読む", "取得", "キャッシュの変更の届け方", and "再描画を減らす仕組み":

- Shown. For every history, the Suspense fallback never commits, every commit shows data for each
  entry that the entry held since it last had no data before commit, and the last commit shows what
  the cache holds ("描画された時点で data は必ずある"; "transition の待機中にデータが消えたエントリ
  がある場合は…コミットせず描画し直して再取得を待つ"; "最初の描画からマウントまでの間にキャッシュが変わ
  った場合も、マウントしたときに同じ規則で届けて取りこぼさない").
- Fetches. For every history, `fn` is asked for an entry exactly when a render reaches it without
  data and without a running fetch ("取得が必要になったときに実行中の取得があれば、新しく始めずにその
  結果を待つ").
- Warnings. For every history, React logs no warning while it renders the component, waits, and
  renders it again. React's development build warns "A component was suspended by an uncached
  promise" when a `use` call in the repeated render gets another promise than its position got
  before, which happens when the entry's fetch ended in the wait and the render now has data.
- Promise. For every `useQuery` or `useQueries` component that commits with fetched data (after
  suspending on initial mount, after suspending again on `clear()`, or after a prior `client.query()`
  fetch), the committed fiber's `use()` thenable is that fetch's fulfilled promise (preserving the
  suspended wait duration when it suspended, and committing without a fallback when prefetched),
  with `displayName` set to the entry's query key when `NODE_ENV !== "production"` and omitted when
  `NODE_ENV === "production"`; data written only by `set()` commits with a fulfilled unnamed
  thenable and no fallback ("データがすでにある描画でも毎回 `use()` を呼び、取得で得たデータにはその
  取得の promise (`status: "fulfilled"`) を渡す"; "開発中 (`process.env.NODE_ENV !== "production"`)
  は、取得の promise にクエリのキーを `displayName` として付ける。本番では付けない").

How the oracle knows: the model steps the cache through the first render, the changes during the
wait, and the answers after it, and collects the values each entry held since it last had no data
before commit, the values it holds at the end, and how many times `fn` was asked for each entry. The
driver mounts the component—with the real `useQuery`, `useQueries`, or two sibling `useQuery`
components—inside `useTransition`'s `startTransition` under a Suspense boundary that already shows
its content, so React keeps the page and must not show the fallback. It makes the changes of the
wait in the task before React renders again: inside `act`, React waits one task after a render
suspends. Item 2's `fn` may set or remove item 1 before its first await. Then the driver answers
every fetch in the order they started, and records each entry's committed `data`, whether the
Suspense fallback committed, the fetches for each entry, any render error, also one React recovered
from by rendering again, and every message React logs to `console.error` or `console.warn`.

Limits: when an entry kept data throughout the wait (or lost and regained data before React checked
again), which of those values an intermediate commit shows is not checked, as a commit may show the
component's state before catching up; `fn` always answers with data (failures and the 1-second rule
belong to the delivery oracle); after the wait only the answers change the cache; one wait, of up to
four changes; one definition with two entries, and only the second may hold data before the mount.
*/

import { format } from "node:util";

import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";
import { act, memo, Suspense, useLayoutEffect, useState, useTransition } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import * as v from "valibot";
import { vi } from "vite-plus/test";

import { defineQueries, QueryProvider, useQueries, useQuery } from "../../src/index.ts";
import type { QueryEntry } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";
import { isolateReact } from "../support/isolate-react.ts";

type Input = 1 | 2;

// A change the app makes to the cache while React waits to render the component again.
type Change =
  | { readonly kind: "answer"; readonly input: Input }
  | { readonly kind: "clear" }
  | { readonly kind: "remove"; readonly input: Input }
  | { readonly kind: "set"; readonly input: Input };

interface History {
  // `query` shows item 1 with useQuery; `queries` shows items 1 and 2 with useQueries;
  // `siblings` mounts <Single item 2 /> followed by <Single item 1 /> under one Suspense boundary.
  readonly kind: "query" | "queries" | "siblings";
  // Whether item 2 holds data before the mount. Item 1 never does, so the first render suspends.
  readonly seeded: boolean;
  // What item 2's fn does to item 1 with `context.client` before its first await, so in the render
  // that starts it: nothing, `set`, or `remove`.
  readonly sideWrite: "none" | "set" | "remove";
  readonly wait: readonly Change[];
}

const input: fc.Arbitrary<Input> = fc.constantFrom(1, 2);

const change: fc.Arbitrary<Change> = fc.oneof(
  fc.record({ kind: fc.constant("answer" as const), input }),
  fc.record({ kind: fc.constant("clear" as const) }),
  fc.record({ kind: fc.constant("remove" as const), input }),
  fc.record({ kind: fc.constant("set" as const), input })
);

const histories: fc.Arbitrary<History> = fc.record({
  kind: fc.constantFrom("query" as const, "queries" as const, "siblings" as const),
  seeded: fc.boolean(),
  sideWrite: fc.constantFrom("none" as const, "set" as const, "remove" as const),
  wait: fc.array(change, { maxLength: 4 }),
});

const MAX_ANSWERS = 8;

interface Call {
  readonly input: Input;
  readonly ordinal: number;
  answered: boolean;
}

interface Expected {
  // For each shown entry, every value it held since it last had no data before commit.
  readonly held: readonly (readonly string[])[];
  // For each shown entry, the value the cache holds at the end.
  readonly final: readonly string[];
  readonly asked: readonly number[];
  readonly reach: readonly string[];
}

function shownOf(history: History): readonly Input[] {
  if (history.kind === "query") {
    return [1];
  }

  return history.kind === "siblings" ? [2, 1] : [1, 2];
}

function answerOf(call: Call): string {
  return `${call.input}#${call.ordinal}`;
}

function waitReach(
  history: History,
  data: ReadonlyMap<Input, string>,
  running: ReadonlyMap<Input, Call>,
  before: { readonly waited: Call | undefined; readonly seeded: boolean },
  reach: Set<string>
): void {
  const waitedInput = before.waited?.input ?? 1;

  if (data.has(waitedInput)) {
    reach.add("data when React renders again");
  } else {
    reach.add(
      running.get(waitedInput) === before.waited
        ? "still waiting when React renders again"
        : "the data is gone when React renders again"
    );
  }

  if (history.kind === "queries" && before.seeded && !data.has(2)) {
    reach.add("another entry loses its data while React waits");
  }

  if (history.kind === "siblings" && before.seeded && !data.has(2)) {
    reach.add("a sibling loses its data while React waits");
  }

  if (
    history.wait.some((step) => {
      return step.kind === "set" && shownOf(history).includes(step.input);
    })
  ) {
    reach.add("set while React waits");
  }
}

function model(history: History): Expected {
  const reach = new Set<string>();
  const shown = shownOf(history);
  const data = new Map<Input, string>(history.seeded ? [[2, "2 seed"]] : []);

  const held = new Map<Input, Set<string>>([
    [1, new Set()],
    [2, new Set(data.values())],
  ]);

  const running = new Map<Input, Call>();
  const calls: Call[] = [];
  const asked = [0, 0];
  let waitingFor: Call | undefined;
  let suspendedSibling: 0 | 1 = 0;

  const write = (id: Input, value: string) => {
    data.set(id, value);
    held.get(id)?.add(value);
  };

  const start = (id: Input) => {
    asked[id - 1] = (asked[id - 1] ?? 0) + 1;
    const call: Call = { input: id, ordinal: asked[id - 1] ?? 0, answered: false };
    calls.push(call);
    running.set(id, call);

    // Item 2's fn writes item 1 as it starts, which ends item 1's running fetch.
    if (id === 2 && history.sideWrite !== "none") {
      reach.add(
        history.sideWrite === "set"
          ? "a fn sets another entry during the render"
          : "a fn removes another entry during the render"
      );
      running.delete(1);

      if (history.sideWrite === "set") {
        write(1, "1 pushed");
      } else {
        data.delete(1);
      }
    }
  };

  // A render pass before commit. Siblings resume at the suspended sibling and only check the
  // earlier sibling before commit once the suspended sibling finishes; useQuery / useQueries start
  // fetches for every missing entry and wait on the first one. Any entry without data in a
  // pre-commit render discards values it held before losing data.
  const renderSiblings = (from: 0 | 1) => {
    waitingFor = undefined;

    for (let index = from; index < shown.length; index += 1) {
      const id = shown[index];

      if (id !== undefined && !data.has(id)) {
        held.get(id)?.clear();

        if (!running.has(id)) {
          start(id);
        }

        suspendedSibling = index === 0 ? 0 : 1;
        waitingFor = running.get(id);

        return;
      }
    }

    // All siblings from `from` onward rendered; before committing, React checks earlier siblings
    // and restarts from the root if one lost its data while React waited.
    if (from === 1 && !data.has(2)) {
      renderSiblings(0);
    }
  };

  const renderPass = () => {
    if (history.kind === "siblings") {
      renderSiblings(suspendedSibling);

      return;
    }

    for (const id of shown) {
      if (!data.has(id)) {
        held.get(id)?.clear();

        if (!running.has(id)) {
          start(id);
        }
      }
    }

    const first = shown.find((id) => {
      return !data.has(id);
    });

    if (first !== undefined) {
      held.get(first)?.clear();

      if (!running.has(first)) {
        start(first);
      }
    }

    waitingFor = first === undefined ? undefined : running.get(first);
  };

  const maybeRender = () => {
    if (waitingFor !== undefined && running.get(waitingFor.input) !== waitingFor) {
      renderPass();
    }
  };

  // An answer goes to the entry's oldest unanswered call; it writes only when that call still runs.
  // clear(), remove, and set end the entry's running fetch.
  const apply = (step: Change) => {
    switch (step.kind) {
      case "answer": {
        const call = calls.find((candidate) => {
          return candidate.input === step.input && !candidate.answered;
        });

        if (call !== undefined) {
          call.answered = true;

          if (running.get(step.input) === call) {
            write(step.input, answerOf(call));
            running.delete(step.input);
          } else {
            reach.add("an answer for a fetch that already ended");
          }
        }

        break;
      }

      case "clear": {
        data.clear();
        running.clear();
        break;
      }

      case "remove": {
        data.delete(step.input);
        running.delete(step.input);
        break;
      }

      case "set": {
        write(step.input, `${step.input} set`);
        running.delete(step.input);
        break;
      }

      default: {
        break;
      }
    }
  };

  renderPass();

  if (history.kind === "queries" && !history.seeded) {
    reach.add("two entries without data at the first render");
  }

  if (history.kind === "siblings" && !history.seeded) {
    reach.add("siblings without data at the first render");
  }

  const before = { waited: waitingFor, seeded: data.has(2) };

  for (const step of history.wait) {
    apply(step);
  }

  waitReach(history, data, running, before, reach);

  // React renders again if the suspended fetch settled during the wait; then the driver answers
  // every fetch in the order they started.
  maybeRender();

  let answers = 0;

  let next = calls.find((call) => {
    return !call.answered;
  });

  while (next !== undefined && answers < MAX_ANSWERS) {
    apply({ kind: "answer", input: next.input });
    maybeRender();
    answers += 1;

    next = calls.find((call) => {
      return !call.answered;
    });
  }

  return {
    held: shown.map((id) => {
      return [...(held.get(id) ?? [])];
    }),
    final: shown.map((id) => {
      return data.get(id) ?? "no data";
    }),
    asked,
    reach: [...reach],
  };
}

// React warns about act() in an environment that does not declare itself a test environment.
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const T0 = Date.UTC(2026, 11, 12);

interface Recorder {
  readonly commit: (slot: number, value: unknown) => void;
  readonly fallback: () => void;
}

type Item = QueryEntry<string, Input>;

function SingleView({
  entry,
  recorder,
  slot,
}: {
  readonly entry: Item;
  readonly recorder: Recorder;
  readonly slot: number;
}): ReactNode {
  const { data } = useQuery(entry);

  useLayoutEffect(() => {
    recorder.commit(slot, data);
  });

  return null;
}

const Single = memo(SingleView);

function PairView({
  entries,
  recorder,
}: {
  readonly entries: readonly [Item, Item];
  readonly recorder: Recorder;
}): ReactNode {
  const results = useQueries(entries);

  const values = results.map((result) => {
    return result.data;
  });

  useLayoutEffect(() => {
    for (const [index, value] of values.entries()) {
      recorder.commit(index, value);
    }
  });

  return null;
}

const Pair = memo(PairView);

function Loading({ recorder }: { readonly recorder: Recorder }): ReactNode {
  useLayoutEffect(() => {
    recorder.fallback();
  });

  return null;
}

interface Starter {
  current: (() => void) | undefined;
}

function Page({
  starterRef,
  child,
}: {
  readonly starterRef: Starter;
  readonly child: ReactNode;
}): ReactNode {
  const [shown, setShown] = useState(false);
  const [, startTransition] = useTransition();

  useLayoutEffect(() => {
    starterRef.current = () => {
      startTransition(() => {
        setShown(true);
      });
    };
  });

  return shown ? child : null;
}

async function flushMicrotasks(times = 40): Promise<void> {
  if (times > 0) {
    await Promise.resolve();
    await flushMicrotasks(times - 1);
  }
}

interface FetchCall {
  readonly input: Input;
  readonly ordinal: number;
  readonly resolve: (value: string) => void;
  answered: boolean;
}

let runs = 0;

async function render(
  history: History,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  runs += 1;
  const calls: FetchCall[] = [];
  const asked = [0, 0];

  const commits: unknown[][] = shownOf(history).map(() => {
    return [];
  });

  let fallbacks = 0;
  const errors: string[] = [];

  const items = defineQueries(`oracle-replay-${runs}`, {
    item: async (id: Input, { client: own }) => {
      if (id === 2 && history.sideWrite === "set") {
        own.set(items.item(1), "1 pushed");
      }

      if (id === 2 && history.sideWrite === "remove") {
        own.remove(items.item(1));
      }

      const { promise, resolve } = Promise.withResolvers<string>();
      asked[id - 1] = (asked[id - 1] ?? 0) + 1;
      calls.push({ input: id, ordinal: asked[id - 1] ?? 0, resolve, answered: false });

      return await promise;
    },
  });

  const client = createTestClient();

  const recorder: Recorder = {
    commit: (slot, value) => {
      commits[slot]?.push(structuredClone(value));
    },
    fallback: () => {
      fallbacks += 1;
    },
  };

  let child: ReactNode;

  if (history.kind === "query") {
    child = <Single entry={items.item(1)} recorder={recorder} slot={0} />;
  } else if (history.kind === "siblings") {
    child = (
      <>
        <Single entry={items.item(2)} recorder={recorder} slot={0} />
        <Single entry={items.item(1)} recorder={recorder} slot={1} />
      </>
    );
  } else {
    child = <Pair entries={[items.item(1), items.item(2)]} recorder={recorder} />;
  }

  const starterRef: Starter = { current: undefined };
  const container = document.createElement("div");
  document.body.append(container);
  let root: Root | undefined;

  const answer = (id: Input) => {
    const call = calls.find((candidate) => {
      return candidate.input === id && !candidate.answered;
    });

    if (call !== undefined) {
      call.answered = true;
      call.resolve(`${call.input}#${call.ordinal}`);
    }
  };

  const apply = (step: Change) => {
    switch (step.kind) {
      case "answer": {
        answer(step.input);
        break;
      }

      case "clear": {
        client.clear();
        break;
      }

      case "remove": {
        client.remove(items.item(step.input));
        break;
      }

      case "set": {
        client.set(items.item(step.input), `${step.input} set`);
        break;
      }

      default: {
        break;
      }
    }
  };

  const wait = async () => {
    await inOrder(history.wait.values(), async (step) => {
      apply(step);
      await flushMicrotasks();
    });
  };

  try {
    if (history.seeded) {
      client.set(items.item(2), "2 seed");
    }

    // A render error that React recovers from by rendering again is still the library's error.
    root = createRoot(container, {
      onRecoverableError: (error) => {
        errors.push(
          error instanceof Error ? `${error.message} (${String(error.cause)})` : String(error)
        );
      },
      onUncaughtError: (error) => {
        errors.push(String(error));
      },
    });
    const created = root;

    await act(async () => {
      created.render(
        <QueryProvider client={client}>
          <Suspense fallback={<Loading recorder={recorder} />}>
            <Page starterRef={starterRef} child={child} />
          </Suspense>
        </QueryProvider>
      );
      await flushMicrotasks();
    });

    const waited = Promise.withResolvers<unknown>();

    // The first render suspends after this callback, and React waits one task before it renders
    // again: a task queued here runs in that wait.
    await act(async () => {
      starterRef.current?.();
      setImmediate(() => {
        waited.resolve(wait());
      });
      await Promise.resolve();
    });
    await waited.promise;

    // A fetch can start after a commit, when the component catches up with the cache.
    await inOrder(Array.from({ length: MAX_ANSWERS }).values(), async () => {
      const next = calls.find((call) => {
        return !call.answered;
      });

      await act(async () => {
        if (next !== undefined) {
          answer(next.input);
        }

        await flushMicrotasks();
      });
    });

    observe("commits", commits);
    observe("fallbacks", fallbacks);
    observe("asked", [...asked]);

    if (errors.length > 0) {
      observe("crash", errors.join("; "));
    }
  } catch (error) {
    observe("crash", String(error));
  } finally {
    const created = root;

    await act(async () => {
      created?.unmount();
      await flushMicrotasks();
    });
    container.remove();
    client.clear();
  }
}

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  const restoreReact = isolateReact();
  const warnings: string[] = [];

  const record = (...args: unknown[]) => {
    warnings.push(format(...args));
  };

  const error = vi.spyOn(console, "error").mockImplementation(record);
  const warn = vi.spyOn(console, "warn").mockImplementation(record);

  try {
    await render(history, observe);
    observe("warnings", warnings);
  } finally {
    error.mockRestore();
    warn.mockRestore();
    restoreReact();
    vi.useRealTimers();
  }
}

const SHOWN = "shown";
const FETCHES = "fetches";
const WARNINGS = "warnings";

function observed(observations: readonly Observation[], checkpoint: string): unknown {
  return observations.find((observation) => {
    return observation.checkpoint === checkpoint;
  })?.value;
}

function crashed(observations: readonly Observation[], law: string): Verdict | undefined {
  const crash = observed(observations, "crash");

  return crash === undefined
    ? undefined
    : violation("crash", "production threw", law, { actual: crash, expected: undefined });
}

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

function checkShown(_: History, observations: readonly Observation[], expected: Expected): Verdict {
  const crash = crashed(observations, SHOWN);

  if (crash !== undefined) {
    return crash;
  }

  const fallbacks = observed(observations, "fallbacks");

  if (fallbacks !== 0) {
    return violation(
      "fallbacks",
      "the Suspense fallback committed while a transition waited on an entry that lost its data",
      SHOWN,
      { actual: fallbacks, expected: 0 }
    );
  }

  const commits = observed(observations, "commits");
  const slots = isList(commits) ? commits : [];

  if (slots.length !== expected.held.length) {
    return violation("commits", "wrong number of shown entries recorded", SHOWN, {
      actual: slots,
      expected: expected.held,
    });
  }

  const strays = slots.flatMap((values, index) => {
    const allowed = expected.held[index] ?? [];

    if (!isList(values) || values.length === 0) {
      return [[index, values]];
    }

    return values.flatMap((value) => {
      return !isText(value) || !allowed.includes(value) ? [[index, value]] : [];
    });
  });

  if (strays.length > 0) {
    return violation(
      "commits",
      "a commit shows a result without data, or a value the entry lost before committing",
      SHOWN,
      { actual: strays, expected: expected.held }
    );
  }

  const last = slots.map((values) => {
    return isList(values) ? values.at(-1) : undefined;
  });

  return (
    differs(
      "commits",
      SHOWN,
      last,
      expected.final,
      "the component ended showing other data than the cache holds"
    ) ?? pass
  );
}

function checkFetches(
  _: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  return (
    crashed(observations, FETCHES) ??
    differs(
      "asked",
      FETCHES,
      observed(observations, "asked"),
      expected.asked,
      "fn was asked for an entry that had data or a running fetch, or not asked for one that had neither"
    ) ??
    pass
  );
}

function checkWarnings(_: History, observations: readonly Observation[], __: Expected): Verdict {
  return (
    crashed(observations, WARNINGS) ??
    differs(
      "warnings",
      WARNINGS,
      observed(observations, "warnings"),
      [],
      "React logged a warning while it rendered the component"
    ) ??
    pass
  );
}

const STATES = [
  "data when React renders again",
  "the data is gone when React renders again",
  "still waiting when React renders again",
  "another entry loses its data while React waits",
  "a sibling loses its data while React waits",
  "set while React waits",
  "an answer for a fetch that already ended",
  "two entries without data at the first render",
  "siblings without data at the first render",
  "a fn sets another entry during the render",
  "a fn removes another entry during the render",
] as const;

const constructed = [
  {
    name: "the fetch ends, then clear(), while React waits",
    enters: ["the data is gone when React renders again"],
    build: (): History => {
      return {
        kind: "query",
        seeded: false,
        sideWrite: "none",
        wait: [{ kind: "answer", input: 1 }, { kind: "clear" }],
      };
    },
  },
  {
    name: "the second entry is removed while React waits on the first",
    enters: ["data when React renders again", "another entry loses its data while React waits"],
    build: (): History => {
      return {
        kind: "queries",
        seeded: true,
        sideWrite: "none",
        wait: [
          { kind: "answer", input: 1 },
          { kind: "remove", input: 2 },
        ],
      };
    },
  },
  {
    name: "a sibling loses its data while React waits on the other",
    enters: ["data when React renders again", "a sibling loses its data while React waits"],
    build: (): History => {
      return {
        kind: "siblings",
        seeded: true,
        sideWrite: "none",
        wait: [
          { kind: "answer", input: 1 },
          { kind: "remove", input: 2 },
        ],
      };
    },
  },
  {
    name: "siblings without data at the first render",
    enters: ["siblings without data at the first render"],
    build: (): History => {
      return { kind: "siblings", seeded: false, sideWrite: "none", wait: [] };
    },
  },
  {
    name: "set while React waits",
    enters: ["set while React waits"],
    build: (): History => {
      return { kind: "query", seeded: false, sideWrite: "none", wait: [{ kind: "set", input: 1 }] };
    },
  },
  {
    name: "clear(), then an answer for the fetch it ended, with two entries",
    enters: [
      "an answer for a fetch that already ended",
      "two entries without data at the first render",
    ],
    build: (): History => {
      return {
        kind: "queries",
        seeded: false,
        sideWrite: "none",
        wait: [{ kind: "clear" }, { kind: "answer", input: 1 }],
      };
    },
  },
  {
    name: "the second entry's fn sets the first before it awaits",
    enters: ["a fn sets another entry during the render"],
    build: (): History => {
      return { kind: "queries", seeded: false, sideWrite: "set", wait: [] };
    },
  },
  {
    name: "the second entry's fn removes the first before it awaits",
    enters: ["a fn removes another entry during the render"],
    build: (): History => {
      return { kind: "queries", seeded: false, sideWrite: "remove", wait: [] };
    },
  },
  {
    name: "nothing changes while React waits",
    enters: ["still waiting when React renders again"],
    build: (): History => {
      return { kind: "query", seeded: false, sideWrite: "none", wait: [] };
    },
  },
] as const;

function historiesFor() {
  return { arbitrary: histories, states: STATES, runs: 40, fixedSeeds: [20_261_212], constructed };
}

function replaceAt(
  trace: readonly Observation[],
  checkpoint: string,
  value: unknown
): readonly Observation[] {
  return trace.map((observation) => {
    return observation.checkpoint === checkpoint ? { ...observation, value } : observation;
  });
}

oracleProperty({
  id: "replay/shown",
  law: {
    statement:
      "For every component or sibling group that mounts in a transition, the Suspense fallback never commits, every commit shows data for each entry that the entry held since React last saw it without data before commit, never a result without data or deleted pre-wait data, whatever the cache did while React waited to render it again; and its last commit shows what the cache holds.",
    authority:
      'SPEC.md, "データを読む": "useQuery は Suspense 前提で、データがない間は suspend する。描画された時点で data は必ずある"; "キャッシュの変更の届け方": "transition の待機中にデータが消えたエントリがある場合は、消えたデータをコミットせず描画し直して再取得を待つ", "値の変更ではなくデータの有無だけを見る".',
    limits:
      "When an entry kept data throughout the wait (or lost and regained data before React checked again), which of those values an intermediate commit shows is not checked: a commit may show the component's state before catching up. fn always answers with data; after the wait only the answers change the cache; one wait, of up to four changes; one definition with two entries.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkShown,
  calibrations: [
    {
      name: "the component commits without data after the cache lost it",
      law: SHOWN,
      history: { constructed: "the fetch ends, then clear(), while React waits" },
      corrupt: (trace) => {
        return replaceAt(trace, "commits", [[undefined, "1#2"]]);
      },
    },
    {
      name: "the component commits the deleted data from before the wait",
      law: SHOWN,
      history: { constructed: "the second entry is removed while React waits on the first" },
      corrupt: (trace) => {
        return replaceAt(trace, "commits", [["1#1"], ["2 seed", "2#1"]]);
      },
    },
    {
      name: "the Suspense fallback commits when a sibling loses its data while React waits",
      law: SHOWN,
      history: { constructed: "a sibling loses its data while React waits on the other" },
      corrupt: (trace) => {
        return replaceAt(trace, "fallbacks", 1);
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#useRendered",
    "src/react/use-base-query.ts#usePresent",
  ],
});

oracleProperty({
  id: "replay/warnings",
  law: {
    statement:
      "For every component or sibling group that mounts in a transition, React logs no warning while it renders the component, waits, and renders it again, whatever the cache did in the wait.",
    authority:
      'Decision by nkfr26 (GitHub nkfr26), 2026-12-18: rendering the library\'s components logs no React warning in development. React warns "A component was suspended by an uncached promise. Creating promises inside a Client Component or hook is not yet supported, except via a Suspense-compatible library or framework."',
    limits:
      "React's development build only; fn always answers with data; after the wait only the answers change the cache; one wait, of up to four changes; one definition with two entries.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkWarnings,
  calibrations: [
    {
      name: "React warns that a component was suspended by an uncached promise",
      law: WARNINGS,
      history: { constructed: "nothing changes while React waits" },
      corrupt: (trace) => {
        return replaceAt(trace, "warnings", [
          "A component was suspended by an uncached promise. Creating promises inside a Client Component or hook is not yet supported, except via a Suspense-compatible library or framework.",
        ]);
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#useRendered",
    "src/react/use-base-query.ts#usePresent",
  ],
});

oracleProperty({
  id: "replay/fetches",
  law: {
    statement:
      "For every component or sibling group that mounts in a transition, fn is asked for an entry exactly when a render reaches it without data and without a running fetch, also when React renders the component again after the cache lost the data, and also when another entry's fn removed it as the render started that fetch.",
    authority:
      'SPEC.md, "取得": "1つのエントリの取得は同時に1つだけにする。取得が必要になったときに実行中の取得があれば、新しく始めずにその結果を待つ".',
    limits:
      "fn always answers with data; after the wait only the answers change the cache; one wait, of up to four changes; one definition with two entries.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkFetches,
  calibrations: [
    {
      name: "the render after the cache lost the data does not fetch again",
      law: FETCHES,
      history: { constructed: "the fetch ends, then clear(), while React waits" },
      corrupt: (trace) => {
        return replaceAt(trace, "asked", [1, 0]);
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#useRendered",
    "src/react/use-base-query.ts#usePresent",
  ],
});

const PROMISE = "promise";
const PROMISE_WAIT_MS = 50;

type PromiseKind = "query" | "queries";

type PromiseMode = "initial mount" | "resuspend after clear" | "prefetched" | "seeded";

type PromiseEnv = "development" | "production";

interface PromiseHistory {
  readonly kind: PromiseKind;
  readonly mode: PromiseMode;
  readonly env: PromiseEnv;
}

interface ObservedThenable {
  readonly status: string | undefined;
  readonly displayName: string | undefined;
  readonly awaitedName: string | undefined;
  readonly waited: boolean;
}

interface PromiseResult {
  readonly fallbacks: number;
  readonly thenables: readonly ObservedThenable[];
}

interface PromiseExpected {
  readonly result: PromiseResult;
  readonly reach: readonly string[];
}

const PROMISE_STATES = [
  "initial mount suspend in development",
  "initial mount suspend in production",
  "resuspend after clear in development",
  "resuspend after clear in production",
  "prefetched without fallback",
  "seeded without fetch promise",
  "useQueries two entries",
] as const;

const PROMISE_HISTORIES: readonly PromiseHistory[] = (["query", "queries"] as const).flatMap(
  (kind) => {
    return (["initial mount", "resuspend after clear", "prefetched", "seeded"] as const).flatMap(
      (mode) => {
        return (["development", "production"] as const).map((env): PromiseHistory => {
          return { kind, mode, env };
        });
      }
    );
  }
);

function promiseModel(history: PromiseHistory): PromiseExpected {
  const keys =
    history.kind === "query"
      ? ['["promise-track","item",1]']
      : ['["promise-track","item",1]', '["promise-track","item",2]'];

  const suspended = history.mode === "initial mount" || history.mode === "resuspend after clear";
  const fetched = history.mode !== "seeded";
  const named = fetched && history.env !== "production";

  const thenables: readonly ObservedThenable[] = keys.map((key) => {
    return {
      status: "fulfilled",
      displayName: named ? key : undefined,
      awaitedName: named ? key : "Promise",
      waited: suspended,
    };
  });

  const reach: string[] = [];

  if (history.mode === "initial mount") {
    reach.push(
      history.env === "production"
        ? "initial mount suspend in production"
        : "initial mount suspend in development"
    );
  } else if (history.mode === "resuspend after clear") {
    reach.push(
      history.env === "production"
        ? "resuspend after clear in production"
        : "resuspend after clear in development"
    );
  } else if (history.mode === "prefetched") {
    reach.push("prefetched without fallback");
  } else {
    reach.push("seeded without fetch promise");
  }

  if (history.kind === "queries") {
    reach.push("useQueries two entries");
  }

  return { result: { fallbacks: suspended ? 1 : 0, thenables }, reach };
}

const awaitedSchema = v.object({
  name: v.optional(v.string()),
  start: v.optional(v.number()),
  end: v.optional(v.number()),
});

const debugInfoEntrySchema = v.object({ awaited: v.optional(awaitedSchema) });

const trackedThenableSchema = v.object({
  status: v.optional(v.string()),
  displayName: v.optional(v.string()),
  _debugInfo: v.optional(v.array(debugInfoEntrySchema)),
});

const fiberDependenciesSchema = v.object({
  _debugThenableState: v.optional(
    v.nullable(v.object({ thenables: v.optional(v.array(trackedThenableSchema)) }))
  ),
});

const hostRootSchema = v.object({
  stateNode: v.optional(v.nullable(v.object({ current: v.optional(v.unknown()) }))),
});

const fiberNodeSchema = v.object({
  type: v.optional(v.unknown()),
  child: v.optional(v.unknown()),
  sibling: v.optional(v.unknown()),
  dependencies: v.optional(v.nullable(fiberDependenciesSchema)),
});

type FiberNode = v.InferOutput<typeof fiberNodeSchema>;

function findFiberByType(candidate: unknown, targetType: unknown): FiberNode | undefined {
  const parsed = v.safeParse(fiberNodeSchema, candidate);

  if (!parsed.success) {
    return undefined;
  }

  if (parsed.output.type === targetType) {
    return parsed.output;
  }

  return (
    findFiberByType(parsed.output.child, targetType) ??
    findFiberByType(parsed.output.sibling, targetType)
  );
}

function readCommittedThenables(
  container: HTMLElement,
  readerType: unknown
): readonly ObservedThenable[] {
  const containerEntry = Object.entries(container).find(([key]) => {
    return key.startsWith("__reactContainer$");
  });

  if (containerEntry === undefined) {
    return [];
  }

  const containerValue: unknown = containerEntry[1];
  const hostRoot = v.safeParse(hostRootSchema, containerValue);

  const currentRoot: unknown = hostRoot.success
    ? (hostRoot.output.stateNode?.current ?? containerValue)
    : containerValue;

  const childFiber = findFiberByType(currentRoot, readerType);
  const rawThenables = childFiber?.dependencies?._debugThenableState?.thenables;

  if (rawThenables === undefined) {
    return [];
  }

  return rawThenables.map((thenable) => {
    const awaited = thenable._debugInfo?.[0]?.awaited;

    return {
      status: thenable.status,
      displayName: thenable.displayName,
      awaitedName: awaited?.name,
      waited:
        awaited?.start !== undefined &&
        awaited.end !== undefined &&
        awaited.end - awaited.start >= PROMISE_WAIT_MS,
    };
  });
}

function PromiseFallback({ onMount }: { readonly onMount: () => void }): ReactNode {
  useLayoutEffect(() => {
    onMount();
  }, [onMount]);

  return <span>loading</span>;
}

function SinglePromiseReader({ entry }: { readonly entry: QueryEntry<string, Input> }): ReactNode {
  const { data } = useQuery(entry);

  return <p>{data}</p>;
}

function MultiPromiseReader({
  entries,
}: {
  readonly entries: readonly [QueryEntry<string, Input>, QueryEntry<string, Input>];
}): ReactNode {
  const [first, second] = useQueries(entries);

  return (
    <p>
      {first.data},{second.data}
    </p>
  );
}

async function drivePromise(
  history: PromiseHistory,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const restoreReact = isolateReact();
  vi.stubEnv("NODE_ENV", history.env);
  vi.useFakeTimers({ toFake: ["performance", "Date"] });

  const deferreds = new Map<Input, PromiseWithResolvers<string>>();

  const items = defineQueries("promise-track", {
    item: async (id: Input) => {
      const deferred = deferreds.get(id);

      if (deferred !== undefined) {
        return await deferred.promise;
      }

      return `prefetched:${id}`;
    },
  });

  const client = createTestClient({ queries: { staleTime: Infinity } });
  const inputs: readonly Input[] = history.kind === "query" ? [1] : [1, 2];
  const readerType = history.kind === "query" ? SinglePromiseReader : MultiPromiseReader;
  let fallbacks = 0;

  const onFallback = () => {
    fallbacks += 1;
  };

  const content =
    history.kind === "query" ? (
      <SinglePromiseReader entry={items.item(1)} />
    ) : (
      <MultiPromiseReader entries={[items.item(1), items.item(2)]} />
    );

  const container = document.createElement("div");
  document.body.append(container);
  let root: Root | undefined;

  const renderTree = () => {
    root?.render(
      <QueryProvider client={client}>
        <Suspense fallback={<PromiseFallback onMount={onFallback} />}>{content}</Suspense>
      </QueryProvider>
    );
  };

  try {
    if (history.mode === "prefetched") {
      await Promise.all(
        inputs.map(async (id) => {
          return await client.query(items.item(id));
        })
      );
    } else if (history.mode === "seeded" || history.mode === "resuspend after clear") {
      for (const id of inputs) {
        client.set(items.item(id), `seed:${id}`);
      }
    } else {
      for (const id of inputs) {
        deferreds.set(id, Promise.withResolvers<string>());
      }
    }

    root = createRoot(container);

    await act(async () => {
      renderTree();
      await Promise.resolve();
    });

    if (history.mode === "resuspend after clear") {
      for (const id of inputs) {
        deferreds.set(id, Promise.withResolvers<string>());
      }

      await act(async () => {
        client.clear();
        await Promise.resolve();
      });
    }

    if (history.mode === "initial mount" || history.mode === "resuspend after clear") {
      await inOrder(inputs.values(), async (id) => {
        vi.advanceTimersByTime(PROMISE_WAIT_MS);

        await act(async () => {
          deferreds.get(id)?.resolve(`fetched:${id}`);
          await Promise.resolve();
        });
      });
    }

    observe("result", { fallbacks, thenables: readCommittedThenables(container, readerType) });
  } catch (error) {
    observe("crash", String(error));
  } finally {
    act(() => {
      root?.unmount();
    });

    container.remove();
    client.clear();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    restoreReact();
  }
}

function checkPromise(
  _: PromiseHistory,
  observations: readonly Observation[],
  expected: PromiseExpected
): Verdict {
  const verdict = differs(
    "result",
    PROMISE,
    observed(observations, "result"),
    expected.result,
    "committed use() thenable did not match the fetch promise and NODE_ENV displayName rule"
  );

  return verdict ?? crashed(observations, PROMISE) ?? pass;
}

oracleProperty({
  id: "replay/promise",
  law: {
    statement:
      'For every useQuery or useQueries component that commits with fetched data (after suspending on initial mount, after suspending again on clear(), or after a prior client.query() fetch), the committed fiber\'s use() thenable is that fetch\'s fulfilled promise (preserving the suspended wait duration when it suspended, and committing without a fallback when prefetched), with displayName set to the entry\'s query key when NODE_ENV !== "production" and omitted when NODE_ENV === "production"; data written only by set() commits with a fulfilled unnamed thenable and no fallback.',
    authority:
      'SPEC.md, "実装の前提": "データがすでにある描画でも毎回 use() を呼び、取得で得たデータにはその取得の promise (status: \\"fulfilled\\") を渡す", "開発中 (process.env.NODE_ENV !== \\"production\\") は、取得の promise にクエリのキーを displayName として付ける。本番では付けない".',
    limits:
      "Observed via React's development fiber _debugThenableState and _debugInfo while toggling process.env.NODE_ENV; single entry with useQuery and two entries with useQueries.",
  },
  histories: { enumerated: PROMISE_HISTORIES, states: PROMISE_STATES },
  model: promiseModel,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drivePromise,
  check: checkPromise,
  calibrations: [
    {
      name: "the committed fiber holds a dummy zero-wait thenable without displayName",
      law: PROMISE,
      history: { enumerated: 0 },
      corrupt: (trace) => {
        return replaceAt(trace, "result", {
          fallbacks: 1,
          thenables: [
            { status: "fulfilled", displayName: undefined, awaitedName: "Promise", waited: false },
          ],
        });
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#useRendered",
    "src/core/query-client.ts#createQueryClient",
  ],
});
