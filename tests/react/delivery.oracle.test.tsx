// @vitest-environment happy-dom

/*
This oracle owns how the cache reaches components: what `useQuery` and `useQueries` show after
each change to the cache, the fallback and the Error Boundary, when a component's render, mount,
focus, or reconnect asks `fn` for an entry, what an Action holds back, and when a component
renders again. It owns `src/react/use-base-query.ts#useBaseQuery` with the helpers it calls, the
client's side of observers (`src/core/query-client.ts#createQueryClient`), staleness
(`src/core/query.ts#isStaleByTime`), focus and reconnect (`src/core/focus.ts#mount`), and the
notifier (`src/core/notify.ts#createNotifier`).

```tsx
const { data, error, isFetching } = useQuery({ ...itemQueries.item(1), select });
// no data → the fallback, and one fetch; a failure a second old or less → the Error Boundary
// a refetch fails → the old data and `error`; client.clear() → the fallback at once
// select throws for new data → the Error Boundary
startTransition(async () => { await upload(); }); // → the data stays as it was until it ends,
// but isFetching turns true at once when a fetch starts
```

When does a component show a change to the cache, and when does it ask `fn` again? At once when no
Action runs; when an Action runs, only the start of a fetch and `clear()` at once, and the rest when
the Action ends. A component fetches what it renders without data, what is stale when it mounts,
and what invalidate, focus, or reconnect finds stale while it is shown.

Three parts decide each result. The cache: each entry's data or failure, the time it was written,
its invalidate marks, its running fetch, its removal, and its garbage collection once no component
shows it. The components: each one is loading, shown, or in its Error Boundary, and observes its
entries from its first commit until it unmounts or throws. The Action: while one runs, a component
keeps the values it showed when the Action started, or when it first committed during it.

The laws, from SPEC.md, "データを読む", "キャッシュの変更の届け方", "Suspense 前提", "クエリのエラー",
"キャッシュを消す操作", "再描画を減らす仕組み", "アプリが渡した関数の例外", and "無限スクロールのクエリ":

- Shown. For every history, once no Action runs, each component shows, for each entry, its data
  through `select`, `confirmed` as the data before `select`, `error` as the failure of the latest
  fetch since the data was written, and `isFetching` as whether a fetch runs; it shows the fallback
  while an entry has no data, and its Error Boundary with the original error when an entry has no
  data and failed less than a second ago and was not invalidated since, or when `select` throws for
  its data, and never while each entry has data as it mounts; a result has `data`, `confirmed`,
  `error`, and `isFetching`, and nothing else ("データがない間は suspend する。描画された時点で
  data は必ずある"; "useQuery はデータがないときだけエラーを Error Boundary に投げる";
  "データがある状態で再取得に失敗した場合は、古いデータを返し続ける"; "失敗から1秒の間、表示しよう
  とすると、再取得せずにエラーを throw する"; "select が throw したときは…Error Boundary に届く";
  "普通のエントリには fetchNextPage と hasNextPage がない").
- Held. For every history, while an Action runs, a component shown since before the Action, or
  since it first committed during it, keeps showing the data, `confirmed`, and `error` it showed
  then; its `isFetching` turns true as soon as a fetch of its entry starts, also one that started
  between its render and its mount, or before it started to read `isFetching`; `clear()` shows its
  fallback at once ("実行中の Action があると、キャッシュの変更は、実行中の Action がすべて終わる
  まで画面に出ない"; "次の2つは transition の外で届ける"; "2つ目は描画の後に始まったこの取得をマ
  ウントしたときに受け取り…"; "Action の実行中に transition の外でマウントした useQuery は…").
- Fetches. For every history, `fn` is asked for an entry exactly when a component renders it
  without data while no fetch runs and its failure, if any, is a second old or was invalidated;
  when a component first commits and the entry is invalidated or older than its `staleTime`, at
  least a second; when invalidate finds it shown or fetching; when focus or reconnect finds it
  shown, stale for one of its components, and not fetching; and never for a removed entry ("1秒の
  規則"; "invalidate は範囲の中のエントリを stale にする。表示中か取得中のエントリはすぐに再取得す
  る"; "消えるまでは再取得しない。invalidate、フォーカス、再接続のどれでも同じ").
- Renders. For every history, a component commits a new render only when a property it read during
  render, or what `select` returned, changed by `Object.is` since its last commit, or when it shows
  again after its fallback, or when its props change; a component that switched entries, or whose
  change an Action held back, may render once more when its state catches up; and `select` is reused
  while its data and function are unchanged ("描画中に読まれたプロパティが変わったときだけ再描画する";
  "select…結果が変わったときだけ再描画する"; "select の結果は、データと select の関数がどちらも前と同
  じときだけ使い回す"; "clear() でデータが消えたコンポーネントは…描画のたびにキャッシュの最新の値を読
  む").
- Shared. For every history, a component that shows, for a property it reads, a value equal to the
  one it showed before, with no fallback, change of entry, or remount between, shows the same
  object ("構造共有は常に有効にする…中身が変わっていない部分は、前のオブジェクトを使い回す"; "結果
  にも構造共有をかける"). The check needs no model: it compares each commit with the one before.

How the oracle knows: the model steps the cache, each component's state, and the Action through
each action, renders each waiting component again when the fetch it waits on ends, and predicts
what each component shows and how many times `fn` was asked for each entry. The driver renders two
components with the real `useQuery` or `useQueries` under one `QueryProvider`, each in its own
Error Boundary and Suspense boundary, mounted one at a time or both in one commit, on a fake clock,
with an `fn` whose answers the history decides, and records every commit.

Limits: no optimistic updates or mutations (they belong to the optimistic oracle); a component
starts reading properties and keeps reading them while subscribed to the same entry (switching to
another entry and committing it starts property tracking fresh for the old entry), only a
`useQuery` component switches its entry (outside a transition) or changes `select` (among
non-throwing selectors); one Action at a time, started with `useTransition`'s `startTransition` as
SPEC.md's examples do; no render throws to an Error Boundary while an Action runs (React commits
nothing for it until the Action ends, and renders it again when the root renders, at a time React
decides); a property a component starts to read during an Action (or `data` after `select` changes
during an Action) is not checked until the Action ends, except `isFetching` once a fetch ran since
(it shows the value in the component's state, which is older than the Action when the property
changed while nothing the component read did); while an Action runs, a component that shows again
after `clear()` is not checked until the Action ends (it reads the latest cache at each render,
and React decides when it renders); `select` reuse is checked only outside an Action; one definition
with two entries.

Decisions, by nkfr26 (GitHub nkfr26), 2026-12-11, made by the coding agent on nkfr26's
delegation: `remove` keeps a shown entry's data and drops the error of an earlier refetch with it,
as the entry is gone on the server and is never fetched again. A component that showed again
after `clear()` during an Action reads the cache at each render while its state waits for the
Action; when the Action ends, the state catches up with one more render, which may show nothing
new. A component that switched entries does the same, once its subscription sets the state to the new
entry. These renders are kept: removing them would need the state and the cache read to be
redesigned. A component whose change an Action held back renders when the Action ends, also when
what it read changed back during the Action (a fetch ended and another started): React applies the
held updates to the state, which then differs from the state it showed.
*/

import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
  act,
  Fragment,
  memo,
  Suspense,
  useEffect,
  useLayoutEffect,
  useState,
  useTransition,
} from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { ErrorBoundary } from "react-error-boundary";
import { vi } from "vite-plus/test";

import { defineQueries, QueryProvider, useQueries, useQuery } from "../../src/index.ts";
import type { QueryClient, QueryEntry, QueryResult } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";

// ---------------------------------------------------------------------------------------------
// Histories

type Input = 1 | 2;

const PROPERTIES = ["data", "error", "isFetching", "confirmed"] as const;

type Property = (typeof PROPERTIES)[number];

type Absent = "absent";

type SwitchSelect = "none" | "title" | "object";

type SelectName = SwitchSelect | "strict";

interface SlotConfig {
  readonly kind: "query" | "queries";
  readonly input: Input;
  readonly reads: readonly Property[];
  readonly staleTime: number | Absent;
  // `strict` throws for a title that ends with "+", which a server edit gives.
  readonly select: SelectName;
  readonly mounted: boolean;
}

type BurstPattern =
  | "set then invalidate"
  | "invalidate then set"
  | "clear, online, then set"
  | "clear, fail, wait, online, then set";

type ClientQueryMode = "plain" | "clear then set" | "clear, fail, then remove";

type Action =
  | {
      readonly kind: "answer";
      readonly input: Input;
      readonly result: "data" | "failure" | "undefined";
    }
  | { readonly kind: "server edits"; readonly input: Input; readonly retitle: boolean }
  | { readonly kind: "invalidate"; readonly scope: Input | "all" }
  | { readonly kind: "set"; readonly input: Input }
  | { readonly kind: "remove"; readonly input: Input }
  | { readonly kind: "clear" }
  | { readonly kind: "visibility"; readonly state: "visible" | "hidden" }
  | { readonly kind: "online" }
  | { readonly kind: "time"; readonly ms: number }
  | { readonly kind: "burst"; readonly input: Input; readonly pattern: BurstPattern }
  | { readonly kind: "client query"; readonly input: Input; readonly mode: ClientQueryMode }
  // `write` changes the component's first entry in the commit that mounts it, before it subscribes.
  | {
      readonly kind: "toggle";
      readonly slot: 0 | 1;
      readonly write: "none" | "set" | "invalidate" | "remove then set";
    }
  // Both components mount or unmount in one commit.
  | { readonly kind: "toggle both" }
  | { readonly kind: "retry"; readonly slot: 0 | 1 }
  | { readonly kind: "read"; readonly slot: 0 | 1; readonly property: Property }
  // Reads a property on the last committed result after commit, outside render.
  | { readonly kind: "peek"; readonly slot: 0 | 1; readonly property: Property }
  // A useQuery component switches to the other entry, outside a transition.
  | { readonly kind: "switch"; readonly slot: 0 | 1; readonly resetReads?: boolean }
  // A useQuery component changes its select function.
  | { readonly kind: "select"; readonly slot: 0 | 1; readonly select: SwitchSelect }
  | { readonly kind: "action starts" }
  | { readonly kind: "action ends" };

type ActionOf<K extends Action["kind"]> = Extract<Action, { readonly kind: K }>;

const CACHE_KINDS = new Set<Action["kind"]>([
  "answer",
  "server edits",
  "invalidate",
  "set",
  "remove",
  "clear",
  "visibility",
  "online",
  "time",
  "burst",
  "client query",
]);

// The steps that change the cache, the server, or the clock; the others change the components.
type CacheAction = ActionOf<
  | "answer"
  | "server edits"
  | "invalidate"
  | "set"
  | "remove"
  | "clear"
  | "visibility"
  | "online"
  | "time"
  | "burst"
  | "client query"
>;

type ComponentAction = Exclude<Action, CacheAction>;

function isCacheAction(step: Action): step is CacheAction {
  return CACHE_KINDS.has(step.kind);
}

interface History {
  readonly provider: "client" | "function";
  readonly clientStaleTime: number | Absent;
  readonly definitionStaleTime: number | Absent;
  readonly gcTime: number | Absent;
  readonly refetchOnWindowFocus: boolean | Absent;
  readonly refetchOnReconnect: boolean | Absent;
  readonly seeds: readonly Input[];
  readonly slots: readonly [SlotConfig, SlotConfig];
  readonly actions: readonly Action[];
}

const input: fc.Arbitrary<Input> = fc.constantFrom(1, 2);
const staleTime = fc.constantFrom<number | Absent>("absent", 0, 2000, Infinity);
const reads = fc.subarray([...PROPERTIES]);

const querySlot = (inputs: fc.Arbitrary<Input>): fc.Arbitrary<SlotConfig> => {
  return fc.record({
    kind: fc.constant("query" as const),
    input: inputs,
    reads,
    staleTime,
    select: fc.constantFrom(
      "none" as const,
      "title" as const,
      "object" as const,
      "strict" as const
    ),
    mounted: fc.boolean(),
  });
};

const queriesSlot: fc.Arbitrary<SlotConfig> = fc.record({
  kind: fc.constant("queries" as const),
  input: fc.constant(1 as const),
  reads,
  staleTime,
  select: fc.constant("none" as const),
  mounted: fc.boolean(),
});

const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constant("answer" as const),
      input,
      result: fc.constantFrom(
        "data" as const,
        "data" as const,
        "data" as const,
        "failure" as const,
        "undefined" as const
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("server edits" as const),
      input,
      retitle: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("invalidate" as const),
      scope: fc.constantFrom<Input | "all">(1, 2, "all"),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("set" as const), input }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("remove" as const), input }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("clear" as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("visibility" as const),
      state: fc.constantFrom("visible" as const, "hidden" as const),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("online" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("time" as const),
      ms: fc.constantFrom(400, 1000, 2500, 6000),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("burst" as const),
      input,
      pattern: fc.constantFrom<BurstPattern>(
        "set then invalidate",
        "invalidate then set",
        "clear, online, then set",
        "clear, fail, wait, online, then set"
      ),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("client query" as const),
      input,
      mode: fc.constantFrom<ClientQueryMode>("plain", "clear then set", "clear, fail, then remove"),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("toggle" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
      write: fc.constantFrom(
        "none" as const,
        "none" as const,
        "set" as const,
        "invalidate" as const,
        "remove then set" as const
      ),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("toggle both" as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("retry" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record(
      {
        kind: fc.constant("switch" as const),
        slot: fc.constantFrom<0 | 1>(0, 1),
        resetReads: fc.boolean(),
      },
      { requiredKeys: ["kind", "slot"] }
    ),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("read" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
      property: fc.constantFrom(...PROPERTIES),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("peek" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
      property: fc.constantFrom(...PROPERTIES),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("select" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
      select: fc.constantFrom<SwitchSelect>("none", "title", "object"),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("action starts" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("action ends" as const) }) }
);

const generated: fc.Arbitrary<History> = fc.record({
  provider: fc.constantFrom("client" as const, "function" as const),
  clientStaleTime: fc.constantFrom<number | Absent>("absent", "absent", 2000, Infinity),
  definitionStaleTime: staleTime,
  gcTime: fc.constantFrom<number | Absent>("absent", 3000, Infinity),
  refetchOnWindowFocus: fc.constantFrom<boolean | Absent>("absent", "absent", false),
  refetchOnReconnect: fc.constantFrom<boolean | Absent>("absent", "absent", false),
  seeds: fc.subarray<Input>([1, 2]),
  slots: fc.tuple(querySlot(fc.constant(1)), fc.oneof(querySlot(input), queriesSlot)),
  actions: fc.array(action, { maxLength: 16 }),
});

// ---------------------------------------------------------------------------------------------
// The model

const T0 = Date.UTC(2026, 11, 11);
const MIN_TIME = 1000;
const DEFAULT_GC_TIME = 5 * 60 * 1000;

interface Content {
  readonly id: Input;
  readonly title: string;
  readonly rev: number;
}

interface FullResult {
  readonly data: unknown;
  readonly confirmed: unknown;
  readonly error: unknown;
  readonly isFetching: unknown;
}

type ResultView = Partial<FullResult>;

type View =
  | { readonly status: "unmounted" }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: string }
  // `results` is undefined when only the status is owed.
  | {
      readonly status: "shown";
      readonly results: readonly ResultView[] | undefined;
      // For each entry, the properties not owed a value: first read during the running Action.
      readonly unchecked?: readonly (readonly Property[])[];
    };

type QueryOutcome =
  | { readonly kind: "data"; readonly data: Content }
  | { readonly kind: "pending" }
  | { readonly kind: "aborted" }
  | { readonly kind: "error"; readonly message: string };

interface Step {
  readonly views: readonly (View | undefined)[];
  readonly asked: readonly [number, number];
  readonly action: boolean;
  // Components that may render once more with nothing changed: their state now catches up with what
  // the Action that just ended held back, or with the entry they switched to.
  readonly catchUp: readonly number[];
  // Key for (entry, select, data) per slot outside an Action, when select should be reused.
  readonly selectKeys: readonly (string | undefined)[];
  readonly queryOutcome?: QueryOutcome;
}

interface Expected {
  readonly steps: readonly Step[];
  readonly reach: readonly string[];
  // A render threw to an Error Boundary while an Action ran (see the limits).
  readonly blocked: boolean;
}

type CacheSettled =
  | { readonly kind: "empty" }
  | { readonly kind: "failed"; readonly error: string; readonly at: number }
  | {
      readonly kind: "data";
      readonly data: Content;
      readonly at: number;
      readonly error?: string;
      readonly invalidated?: true;
      readonly removed?: true;
    };

interface ModelCall {
  readonly input: Input;
  readonly ordinal: number;
  answered: boolean;
}

interface CacheEntry {
  settled: CacheSettled;
  // Invalidated while it had no data and no component or fetch to refetch it.
  mark: boolean;
  fetch: ModelCall | undefined;
  gcAt: number | undefined;
  readonly observers: Set<number>;
}

interface SlotModel {
  readonly index: number;
  readonly config: SlotConfig;
  inputs: readonly Input[];
  // The entries its last commit subscribed to; a render of other entries subscribes when it
  // commits.
  observed: readonly Input[];
  readonly staleTime: number;
  select: SelectName;
  // Only grows: a component keeps tracking every property it has read.
  reads: readonly Property[];
  mounted: boolean;
  phase: "pending" | "hidden" | "shown" | "error";
  error: string;
  observing: boolean;
  // The fetch the component suspended on; a restart of it by invalidate keeps it waiting.
  waitingFor: ModelCall | undefined;
  base: readonly FullResult[] | undefined;
  // Urgent isFetching updates delivered while the component read isFetching, since `base`.
  urgentFetch: Map<Input, boolean>;
  // Properties it started to read during the running Action.
  lateReads: Set<Property>;
  unknown: boolean;
  // The running Action held back a change of what it read.
  heldChange: boolean;
  // Properties read after commit (outside render) with their value at peek time.
  peeked: Map<Property, string>;
  // Properties tracked per entry while subscribed; pruned when switching away and committing.
  tracked: Map<Input, Set<Property>>;
  // Properties previously tracked for an entry before it was pruned on switch.
  pruned: Map<Input, Set<Property>>;
}

function isShown(slot: SlotModel): boolean {
  return slot.phase === "shown";
}

function inputsOf(config: SlotConfig): readonly Input[] {
  return config.kind === "queries" ? [1, 2] : [config.input];
}

function selected(select: SelectName, content: Content): unknown {
  if (select === "title" || select === "strict") {
    return content.title;
  }

  return select === "object" ? { id: content.id } : content;
}

function selectThrows(select: SelectName, content: Content): boolean {
  return select === "strict" && content.title.endsWith("+");
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isContent(value: unknown): value is Content {
  return isObject(value) && "id" in value && "title" in value && "rev" in value;
}

function pick(properties: readonly Property[], all: FullResult): ResultView {
  return Object.fromEntries(
    properties.map((property) => {
      return [property, all[property]] as const;
    })
  );
}

function given<T>(value: T | Absent, otherwise: T): T {
  return value === "absent" ? otherwise : value;
}

function model(history: History): Expected {
  let now = T0;
  let sets = 0;
  let inAction = false;
  let blocked = false;
  let catchUp: number[] = [];
  let queryOutcome: QueryOutcome | undefined;

  const server = new Map<Input, { title: string; rev: number }>([
    [1, { title: "a", rev: 1 }],
    [2, { title: "b", rev: 1 }],
  ]);

  const cache = new Map<Input, CacheEntry>();
  const calls: ModelCall[] = [];
  const reach = new Set<string>();
  const steps: Step[] = [];
  const clientStaleTime = given(history.clientStaleTime, 0);

  const slots: SlotModel[] = history.slots.map((config, index) => {
    return {
      index,
      config,
      inputs: inputsOf(config),
      observed: [],
      staleTime: given(config.staleTime, given(history.definitionStaleTime, clientStaleTime)),
      select: config.select,
      reads: config.reads,
      mounted: false,
      phase: "pending",
      error: "",
      observing: false,
      waitingFor: undefined,
      base: undefined,
      urgentFetch: new Map(),
      lateReads: new Set(),
      unknown: false,
      heldChange: false,
      peeked: new Map(),
      tracked: new Map(),
      pruned: new Map(),
    };
  });

  const contentOf = (id: Input): Content => {
    const current = server.get(id) ?? { title: "", rev: 0 };

    return { id, title: current.title, rev: current.rev };
  };

  const isStale = (entry: CacheEntry | undefined, time: number): boolean => {
    if (entry === undefined) {
      return true;
    }

    const { settled } = entry;

    if (settled.kind === "data" && settled.removed === true) {
      return false;
    }

    if (settled.kind === "empty" || entry.mark) {
      return true;
    }

    if (settled.kind === "failed") {
      return now - settled.at >= MIN_TIME;
    }

    return settled.invalidated === true || now - settled.at >= Math.max(MIN_TIME, time);
  };

  // An entry no component shows and no fetch keeps is dropped gcTime after it settles, at least a
  // second later; a removed one at once.
  const scheduleGc = (entry: CacheEntry) => {
    entry.gcAt = undefined;
    const removed = entry.settled.kind === "data" && entry.settled.removed === true;
    const time = given(history.gcTime, DEFAULT_GC_TIME);
    let delay: number | undefined = removed ? 0 : Math.max(MIN_TIME, time);

    if (!removed && time === Infinity) {
      delay = undefined;
    }

    if (entry.observers.size === 0 && entry.fetch === undefined && delay !== undefined) {
      entry.gcAt = now + delay;
    }
  };

  const collect = () => {
    for (const [id, entry] of cache) {
      if (entry.gcAt !== undefined && entry.gcAt <= now) {
        reach.add(
          entry.settled.kind === "data" && entry.settled.removed === true
            ? "a removed entry is dropped"
            : "an entry is collected"
        );
        cache.delete(id);
      }
    }
  };

  const build = (id: Input): CacheEntry => {
    const existing = cache.get(id);

    if (existing !== undefined) {
      return existing;
    }

    const created: CacheEntry = {
      settled: { kind: "empty" },
      mark: false,
      fetch: undefined,
      gcAt: undefined,
      observers: new Set(),
    };

    cache.set(id, created);

    return created;
  };

  const fullResultsOf = (slot: SlotModel): FullResult[] => {
    return slot.inputs.map((id) => {
      const entry = cache.get(id);
      const settled = entry?.settled;

      if (entry === undefined || settled?.kind !== "data") {
        return { data: undefined, error: undefined, isFetching: undefined, confirmed: undefined };
      }

      return {
        data: selected(slot.select, settled.data),
        error: settled.error ?? null,
        isFetching: entry.fetch !== undefined,
        confirmed: settled.data,
      };
    });
  };

  const resultsOf = (slot: SlotModel): ResultView[] => {
    return fullResultsOf(slot).map((result) => {
      return pick(slot.reads, result);
    });
  };

  const startFetch = (id: Input) => {
    const entry = build(id);

    const call: ModelCall = {
      input: id,
      ordinal:
        calls.filter((candidate) => {
          return candidate.input === id;
        }).length + 1,
      answered: false,
    };

    calls.push(call);
    const previous = entry.fetch;
    entry.fetch = call;
    entry.mark = false;
    entry.gcAt = undefined;

    for (const slot of slots) {
      if (previous !== undefined && slot.waitingFor === previous) {
        slot.waitingFor = call;
      }
    }

    // The start of a fetch reaches a component at once, also while an Action runs.
    for (const slot of slots) {
      if (
        inAction &&
        slot.observing &&
        slot.base !== undefined &&
        slot.inputs.includes(id) &&
        slot.reads.includes("isFetching")
      ) {
        reach.add("a fetch starts during an Action");

        const shownFetching =
          slot.urgentFetch.get(id) ?? slot.base[slot.inputs.indexOf(id)]?.isFetching === true;

        if (shownFetching) {
          catchUp.push(slot.index);
        }

        slot.urgentFetch.set(id, true);
      }
    }
  };

  const fetchEntry = (id: Input) => {
    if (build(id).fetch === undefined) {
      startFetch(id);
    }
  };

  const setData = (id: Input, content: Content) => {
    const entry = build(id);
    entry.fetch = undefined;
    entry.settled = { kind: "data", data: content, at: now };
    entry.mark = false;
    scheduleGc(entry);
  };

  const unobserve = (slot: SlotModel) => {
    slot.observing = false;

    for (const id of slot.observed) {
      const entry = cache.get(id);

      if (entry !== undefined) {
        entry.observers.delete(slot.index);
        scheduleGc(entry);
      }
    }
  };

  const subscribe = (slot: SlotModel) => {
    slot.observing = true;
    slot.observed = slot.inputs;

    for (const [index, id] of slot.inputs.entries()) {
      const entry = build(id);
      entry.observers.add(slot.index);
      entry.gcAt = undefined;
      const rendered = inAction ? slot.base?.[index]?.isFetching : undefined;

      // A fetch that started since the render reaches the component at once; one that ended waits
      // for the Action.
      if (rendered === false && entry.fetch !== undefined) {
        reach.add("a fetch starts between a render and its mount during an Action");
      } else if (rendered === true && entry.fetch === undefined) {
        reach.add("a fetch ends between a render and its mount during an Action");
      }

      if (
        inAction &&
        slot.base !== undefined &&
        slot.reads.includes("isFetching") &&
        entry.fetch !== undefined
      ) {
        slot.urgentFetch.set(id, true);
      }
    }

    for (const id of slot.inputs) {
      const entry = cache.get(id);

      if (isStale(entry, slot.staleTime)) {
        if (entry?.settled.kind === "data") {
          reach.add(
            entry.settled.invalidated === true
              ? "invalidated data is fetched on mount"
              : "stale on mount"
          );
        }

        fetchEntry(id);
      }
    }

    for (const [id, tracked] of slot.tracked) {
      if (!slot.inputs.includes(id)) {
        slot.pruned.set(id, tracked);
        slot.tracked.delete(id);
      }
    }
  };

  const trackCommit = (slot: SlotModel) => {
    for (const id of slot.inputs) {
      const existing = slot.tracked.get(id);

      if (existing === undefined) {
        const previous = slot.pruned.get(id);

        if (
          previous !== undefined &&
          [...previous].some((property) => {
            return !slot.reads.includes(property);
          })
        ) {
          reach.add("a component returns to an entry with fewer reads");
        }
      } else if (
        [...existing].some((property) => {
          return !slot.reads.includes(property);
        })
      ) {
        blocked = true;
      }

      const tracked = existing ?? new Set<Property>();

      for (const property of slot.reads) {
        tracked.add(property);
      }

      slot.tracked.set(id, tracked);
    }
  };

  const commit = (slot: SlotModel, deferred = false) => {
    const revealed = slot.phase === "hidden";
    const switched = slot.observing && slot.observed.join(",") !== slot.inputs.join(",");
    slot.phase = "shown";
    slot.waitingFor = undefined;
    trackCommit(slot);

    if (inAction && (revealed || switched)) {
      slot.unknown = true;
    } else if (inAction && !slot.observing) {
      reach.add("a component commits during an Action");
      slot.base = fullResultsOf(slot);
      slot.urgentFetch = new Map();
      slot.heldChange = false;
    }

    // A switched component, or one waking from a cleared entry, reads the cache until its state
    // holds the new snapshot, which takes one more render.
    if ((switched || revealed) && !inAction) {
      catchUp.push(slot.index);
    }

    if (switched) {
      unobserve(slot);
    }

    if (!slot.observing && !deferred) {
      subscribe(slot);
    }
  };

  const toBoundary = (slot: SlotModel, error: string) => {
    blocked ||= inAction;
    slot.phase = "error";
    slot.error = error;
    slot.waitingFor = undefined;
    slot.tracked.clear();
    slot.pruned.clear();

    if (slot.observing) {
      unobserve(slot);
    }
  };

  const throwsInSelect = (slot: SlotModel): boolean => {
    return slot.inputs.some((id) => {
      const settled = cache.get(id)?.settled;

      return settled?.kind === "data" && selectThrows(slot.select, settled.data);
    });
  };

  // Each entry without data is fetched in order, unless a fetch runs; false when a failure a second
  // old or less throws.
  const fetchMissing = (slot: SlotModel, retrying: boolean): boolean => {
    for (const id of slot.inputs) {
      const entry = cache.get(id);

      if (entry?.settled.kind === "data" || entry?.fetch !== undefined) {
        continue;
      }

      if (entry?.settled.kind === "failed" && !isStale(entry, 0)) {
        reach.add(
          retrying ? "a retry within a second throws again" : "an Error Boundary shows a failure"
        );
        toBoundary(slot, entry.settled.error);

        return false;
      }

      if (entry?.settled.kind === "failed") {
        reach.add("a failure a second old is fetched again");
      }

      fetchEntry(id);
    }

    return true;
  };

  // A render: the entries without data are fetched; then the component suspends on the first entry
  // without data, or `select` throws.
  const renderSlot = (slot: SlotModel, retrying = false, deferred = false) => {
    if (!fetchMissing(slot, retrying)) {
      return;
    }

    const missing = slot.inputs.find((id) => {
      return cache.get(id)?.settled.kind !== "data";
    });

    if (missing === undefined && throwsInSelect(slot)) {
      reach.add("select throws in a render");
      toBoundary(slot, "select");

      return;
    }

    if (missing === undefined) {
      commit(slot, deferred);

      return;
    }

    if (slot.inputs.length > 1 && missing === slot.inputs[1]) {
      reach.add("useQueries waits on its second entry");
    }

    slot.phase = slot.observing ? "hidden" : "pending";
    slot.waitingFor = cache.get(missing)?.fetch;
  };

  // A render of the root renders again each component that never committed, as it has no committed
  // render to keep.
  const renderRoot = () => {
    for (const slot of slots) {
      if (slot.mounted && slot.phase === "pending") {
        renderSlot(slot);
      }
    }
  };

  // A waiting component renders again when the fetch it waits on ends, or is aborted.
  const settle = () => {
    for (;;) {
      const ready = slots.find((slot) => {
        return (
          slot.mounted &&
          (slot.phase === "pending" || slot.phase === "hidden") &&
          slot.waitingFor !== undefined &&
          cache.get(slot.waitingFor.input)?.fetch !== slot.waitingFor
        );
      });

      if (ready === undefined) {
        break;
      }

      renderSlot(ready);
    }

    // Data that `select` throws for reaches a shown component, which renders and throws; an Action
    // holds the data, and the throw, until it ends.
    for (const slot of slots) {
      if (slot.mounted && isShown(slot) && throwsInSelect(slot)) {
        if (!inAction) {
          reach.add("select throws for new data");
          toBoundary(slot, "select");
        } else if (slot.unknown || slot.base === undefined) {
          blocked = true;
        }
      }
    }

    collect();
  };

  const invalidate = (id: Input) => {
    const entry = cache.get(id);

    if (entry === undefined || (entry.settled.kind === "data" && entry.settled.removed === true)) {
      return;
    }

    if (entry.settled.kind === "data") {
      entry.settled = { ...entry.settled, invalidated: true };
    }

    if (entry.observers.size > 0 || entry.fetch !== undefined) {
      startFetch(id);
    } else {
      if (entry.settled.kind === "failed") {
        reach.add("a failure no component shows is invalidated");
      }

      entry.mark = true;
    }
  };

  const unmount = (slot: SlotModel) => {
    if (slot.observing) {
      unobserve(slot);
    }

    slot.mounted = false;
    slot.phase = "pending";
    slot.waitingFor = undefined;
    slot.base = undefined;
    slot.unknown = false;
    slot.heldChange = false;
    slot.peeked.clear();
    slot.tracked.clear();
    slot.pruned.clear();
  };

  // Renders a component that mounts; it commits, or waits, without subscribing yet.
  const mount = (slot: SlotModel) => {
    if (inAction) {
      reach.add("a component mounts during an Action");
    }

    slot.mounted = true;
    slot.phase = "pending";

    if (
      slot.inputs.some((id) => {
        const settled = cache.get(id)?.settled;

        return settled?.kind === "data" && settled.removed === true;
      })
    ) {
      reach.add("a component mounts a removed entry");
    }

    renderSlot(slot, false, true);
  };

  const viewOf = (slot: SlotModel): View | undefined => {
    if (!slot.mounted) {
      return { status: "unmounted" };
    }

    if (slot.phase === "error") {
      return { status: "error", error: slot.error };
    }

    if (slot.phase !== "shown") {
      return { status: "loading" };
    }

    if (inAction && slot.unknown) {
      return { status: "shown", results: undefined };
    }

    const latest = resultsOf(slot);

    if (!inAction || slot.base === undefined) {
      return { status: "shown", results: latest };
    }

    const heldResults = slot.base.map((result, index) => {
      const id = slot.inputs[index];

      const data = isContent(result.confirmed)
        ? selected(slot.select, result.confirmed)
        : result.data;

      const urgent = id === undefined ? undefined : slot.urgentFetch.get(id);

      return urgent === undefined ? { ...result, data } : { ...result, data, isFetching: urgent };
    });

    const held = heldResults.map((result) => {
      return pick(slot.reads, result);
    });

    if (JSON.stringify(held) !== JSON.stringify(latest)) {
      reach.add("an Action holds a change");
      slot.heldChange = true;
    }

    if (slot.lateReads.size > 0) {
      // isFetching read late is owed its urgent value once an urgent fetch update ran since the read.
      const unchecked = slot.inputs.map((id) => {
        return [...slot.lateReads].filter((property) => {
          return property !== "isFetching" || !slot.urgentFetch.has(id);
        });
      });

      return {
        status: "shown",
        results: heldResults.map((result, index) => {
          const skipped = unchecked[index] ?? [];

          return pick(
            slot.reads.filter((property) => {
              return !skipped.includes(property);
            }),
            result
          );
        }),
        unchecked,
      };
    }

    return { status: "shown", results: held };
  };

  const askedOf = (id: Input) => {
    return calls.filter((call) => {
      return call.input === id;
    }).length;
  };

  const selectKeyOf = (slot: SlotModel): string | undefined => {
    if (inAction || !slot.mounted || slot.phase !== "shown" || slot.select === "none") {
      return undefined;
    }

    const [id] = slot.inputs;

    if (slot.inputs.length !== 1 || id === undefined) {
      return undefined;
    }

    const settled = cache.get(id)?.settled;

    return settled?.kind === "data"
      ? `${id}|${slot.select}|${JSON.stringify(settled.data)}`
      : undefined;
  };

  const SELECT_REUSE_KINDS = new Set<Action["kind"]>([
    "invalidate",
    "answer",
    "read",
    "remove",
    "visibility",
    "online",
  ]);

  const record = (step?: Action) => {
    for (const slot of slots) {
      if (slot.mounted && slot.phase === "shown" && slot.peeked.size > 0) {
        const current = fullResultsOf(slot);

        for (const [property, before] of slot.peeked) {
          if (slot.reads.includes(property)) {
            slot.peeked.delete(property);
          } else {
            const after = JSON.stringify(
              current.map((result) => {
                return result[property];
              })
            );

            if (after !== before) {
              reach.add("a property read after commit changes");
            }
          }
        }
      }
    }

    const selectKeys = slots.map(selectKeyOf);
    const previousSelectKeys = steps.at(-1)?.selectKeys;

    if (step !== undefined && SELECT_REUSE_KINDS.has(step.kind)) {
      for (const [index, key] of selectKeys.entries()) {
        if (key !== undefined && key === previousSelectKeys?.[index]) {
          reach.add("select is reused for unchanged data");
        }
      }
    }

    const recorded: Step =
      queryOutcome === undefined
        ? {
            views: slots.map(viewOf),
            asked: [askedOf(1), askedOf(2)],
            action: inAction,
            catchUp,
            selectKeys,
          }
        : {
            views: slots.map(viewOf),
            asked: [askedOf(1), askedOf(2)],
            action: inAction,
            catchUp,
            selectKeys,
            queryOutcome,
          };

    steps.push(recorded);
    catchUp = [];
    queryOutcome = undefined;
  };

  // Setup: the seeds are written, then the components mounted at the start render.
  for (const id of history.seeds) {
    setData(id, contentOf(id));
  }

  for (const slot of slots) {
    if (slot.config.mounted) {
      slot.mounted = true;
      renderSlot(slot);
    }
  }

  settle();
  record();

  const answer = (step: ActionOf<"answer">) => {
    const call = calls.find((candidate) => {
      return candidate.input === step.input && !candidate.answered;
    });

    if (call === undefined) {
      return;
    }

    call.answered = true;
    const entry = cache.get(step.input);

    if (entry?.fetch !== call) {
      reach.add("an aborted fetch's answer is dropped");

      return;
    }

    entry.fetch = undefined;

    if (step.result === "data") {
      setData(step.input, contentOf(step.input));

      return;
    }

    const error = step.result === "failure" ? `${step.input}#${call.ordinal}` : "undefined";

    if (entry.settled.kind === "data") {
      reach.add("a refetch fails with data");
    }

    entry.settled =
      entry.settled.kind === "data"
        ? { ...entry.settled, error }
        : { kind: "failed", error, at: now };
    scheduleGc(entry);

    // A component that waits on another of its entries renders again for this failure, and throws.
    for (const slot of slots) {
      if (
        entry.settled.kind === "failed" &&
        slot.mounted &&
        slot.observing &&
        slot.phase === "hidden" &&
        slot.inputs.includes(step.input) &&
        slot.waitingFor?.input !== step.input
      ) {
        reach.add("useQueries throws while it waits on another entry");
        renderSlot(slot);
      }
    }
  };

  const remove = (id: Input) => {
    const entry = cache.get(id);

    if (entry === undefined) {
      return;
    }

    entry.fetch = undefined;

    if (entry.observers.size === 0) {
      cache.delete(id);
    } else if (entry.settled.kind === "data") {
      reach.add("a shown entry is removed");
      entry.settled = {
        kind: "data",
        data: entry.settled.data,
        at: entry.settled.at,
        removed: true,
      };
    } else {
      reach.add("an entry a component waits on is removed");
    }
  };

  const clear = () => {
    if (inAction) {
      reach.add("clear() during an Action");
    }

    for (const [id, entry] of cache) {
      entry.fetch = undefined;
      entry.gcAt = undefined;

      if (entry.observers.size === 0) {
        cache.delete(id);
      } else {
        entry.settled = { kind: "empty" };
        entry.mark = false;
      }
    }

    for (const slot of slots) {
      if (slot.mounted && slot.observing) {
        renderSlot(slot);
      }
    }
  };

  const refetchOnEvent = (step: ActionOf<"visibility" | "online">) => {
    const enabled =
      step.kind === "online"
        ? given(history.refetchOnReconnect, true)
        : step.state === "visible" && given(history.refetchOnWindowFocus, true);

    if (!enabled) {
      return;
    }

    for (const [id, entry] of cache) {
      const stale = [...entry.observers].some((index) => {
        return isStale(entry, slots[index]?.staleTime ?? 0);
      });

      if (entry.fetch === undefined && stale) {
        reach.add("focus or reconnect refetches");
        startFetch(id);
      }
    }
  };

  const toggleBoth = () => {
    const mounting = slots.filter((slot) => {
      return !slot.mounted;
    });

    for (const slot of slots) {
      if (slot.mounted) {
        unmount(slot);
      }
    }

    for (const slot of mounting) {
      mount(slot);
    }

    if (mounting.length === slots.length) {
      reach.add(
        inAction ? "two components mount at once during an Action" : "two components mount at once"
      );
    }

    // Each subscribes in the order of the tree.
    for (const slot of mounting) {
      if (isShown(slot) && !slot.observing) {
        subscribe(slot);
      }
    }
  };

  const writeBeforeMount = (
    write: ActionOf<"toggle">["write"],
    slot: SlotModel,
    first: Input
  ): boolean => {
    if (write === "set") {
      reach.add("the cache changes between a render and its mount");

      if (!inAction && isShown(slot) && cache.get(first)?.fetch !== undefined) {
        reach.add("a fetch ends between a render and its mount");
      }

      sets += 1;
      setData(first, { id: first, title: `set ${sets}`, rev: 100 + sets });

      return false;
    }

    if (write === "invalidate") {
      reach.add("the cache changes between a render and its mount");
      invalidate(first);

      return false;
    }

    if (write === "remove then set") {
      reach.add("the cache changes between a render and its mount");
      const hadData = cache.get(first)?.settled.kind === "data";
      remove(first);
      const becameEmpty = isShown(slot) && cache.get(first) === undefined;

      if (becameEmpty && hadData) {
        reach.add("an entry is removed between a render and its mount");
      }

      return becameEmpty;
    }

    return false;
  };

  const restoreUrgent = (id: Input, priorUrgent: readonly (boolean | undefined)[]) => {
    for (const candidate of slots) {
      const prior = priorUrgent[candidate.index];

      if (prior === undefined) {
        candidate.urgentFetch.delete(id);
      } else {
        candidate.urgentFetch.set(id, prior);
      }
    }
  };

  const toggle = (step: ActionOf<"toggle">, slot: SlotModel) => {
    if (slot.mounted) {
      unmount(slot);

      return;
    }

    mount(slot);
    const first = slot.inputs[0] ?? 1;
    const becameEmpty = writeBeforeMount(step.write, slot, first);

    // The render above may have committed it.
    if (isShown(slot) && !slot.observing) {
      const priorUrgent =
        step.write === "remove then set"
          ? slots.map((candidate) => {
              return candidate.urgentFetch.get(first);
            })
          : undefined;

      subscribe(slot);

      if (step.write === "remove then set") {
        sets += 1;
        setData(first, { id: first, title: `set ${sets}`, rev: 100 + sets });

        if (priorUrgent !== undefined) {
          restoreUrgent(first, priorUrgent);
        }

        if (becameEmpty) {
          catchUp.push(slot.index, slot.index, slot.index, slot.index);

          if (inAction) {
            slot.unknown = true;
          }
        }
      }
    } else if (step.write === "remove then set") {
      sets += 1;
      setData(first, { id: first, title: `set ${sets}`, rev: 100 + sets });
    }
  };

  const read = (property: Property, slot: SlotModel) => {
    if (slot.reads.includes(property)) {
      return;
    }

    slot.reads = PROPERTIES.filter((candidate) => {
      return candidate === property || slot.reads.includes(candidate);
    });

    if (slot.mounted && slot.phase === "shown") {
      for (const id of slot.inputs) {
        slot.tracked.get(id)?.add(property);
      }
    }

    const held = inAction && slot.base !== undefined && slot.phase === "shown" && !slot.unknown;
    reach.add(held ? "a component starts reading during an Action" : "a component starts reading");

    // It shows the value in its state, which the Action holds and which can be older than the
    // Action when the property changed while nothing it read did. A running fetch reaches
    // isFetching at once.
    if (inAction) {
      slot.lateReads.add(property);
    }

    if (!held || property !== "isFetching") {
      return;
    }

    for (const id of slot.inputs) {
      if (cache.get(id)?.fetch !== undefined) {
        reach.add("a component starts reading isFetching during an Action while a fetch runs");
        slot.urgentFetch.set(id, true);
      }
    }
  };

  const switchEntry = (slot: SlotModel, resetReads: boolean) => {
    slot.inputs = [slot.inputs[0] === 1 ? 2 : 1];

    if (resetReads) {
      slot.reads = slot.config.reads;
    }

    if (slot.mounted && slot.phase !== "error") {
      reach.add(
        inAction ? "a component switches entries during an Action" : "a component switches entries"
      );
      renderSlot(slot);
    }
  };

  const changeSelect = (slot: SlotModel, next: SwitchSelect) => {
    if (slot.config.kind !== "query" || slot.select === next) {
      return;
    }

    slot.select = next;

    if (!slot.mounted || slot.phase !== "shown") {
      return;
    }

    reach.add("a component changes select");

    if (inAction) {
      slot.lateReads.add("data");
      slot.heldChange = true;
    }
  };

  const startAction = () => {
    if (inAction) {
      return;
    }

    inAction = true;

    for (const slot of slots) {
      if (slot.mounted && slot.phase === "shown") {
        slot.base = fullResultsOf(slot);
        slot.urgentFetch = new Map();
        slot.unknown = false;
        slot.heldChange = false;
      }
    }
  };

  const endAction = () => {
    inAction = false;

    for (const slot of slots) {
      slot.lateReads = new Set();
    }

    // React renders what the Action held back, also when it changed back since.
    catchUp = slots.flatMap((slot) => {
      return slot.unknown || slot.heldChange ? [slot.index] : [];
    });

    for (const slot of slots) {
      slot.base = undefined;
      slot.unknown = false;
      slot.heldChange = false;
    }
  };

  // The driver renders the root for these steps; a read of a property already read, or a switch or
  // select change on a useQueries component (or to the same select), changes nothing.
  const rendersRoot = (step: Action): boolean => {
    return (
      step.kind === "toggle" ||
      step.kind === "toggle both" ||
      step.kind === "retry" ||
      (step.kind === "read" && slots[step.slot]?.reads.includes(step.property) === false) ||
      (step.kind === "switch" && slots[step.slot]?.config.kind === "query") ||
      (step.kind === "select" &&
        slots[step.slot]?.config.kind === "query" &&
        slots[step.slot]?.select !== step.select)
    );
  };

  const clearEntries = () => {
    for (const [id, entry] of cache) {
      entry.fetch = undefined;
      entry.gcAt = undefined;

      if (entry.observers.size === 0) {
        cache.delete(id);
      } else {
        entry.settled = { kind: "empty" };
        entry.mark = false;
      }
    }
  };

  const syncFail = (id: Input) => {
    const entry = build(id);

    const ordinal =
      calls.filter((candidate) => {
        return candidate.input === id;
      }).length + 1;

    calls.push({ input: id, ordinal, answered: true });
    entry.fetch = undefined;
    entry.mark = false;
    entry.settled =
      entry.settled.kind === "data"
        ? { ...entry.settled, error: `${id}#${ordinal}` }
        : { kind: "failed", error: `${id}#${ordinal}`, at: now };
    scheduleGc(entry);
  };

  const finishCoalescedSet = (
    id: Input,
    hadFetch: boolean,
    hadUrgent: boolean,
    priorUrgent: readonly (boolean | undefined)[]
  ) => {
    sets += 1;
    setData(id, { id, title: `set ${sets}`, rev: 100 + sets });

    for (const slot of slots) {
      const prior = priorUrgent[slot.index];

      if (
        hadFetch &&
        hadUrgent &&
        inAction &&
        slot.observing &&
        slot.base !== undefined &&
        slot.inputs.includes(id) &&
        slot.reads.includes("isFetching")
      ) {
        slot.urgentFetch.set(id, false);
      } else if (prior === undefined) {
        slot.urgentFetch.delete(id);
      } else {
        slot.urgentFetch.set(id, prior);
      }
    }
  };

  const renderClearedSlots = () => {
    for (const slot of slots) {
      if (
        slot.mounted &&
        slot.observing &&
        slot.inputs.some((entryId) => {
          return cache.get(entryId)?.settled.kind !== "data";
        })
      ) {
        renderSlot(slot);
      }
    }
  };

  const burstReconnect = (
    id: Input,
    hadFetch: boolean,
    observed: boolean,
    priorUrgent: readonly (boolean | undefined)[],
    withFailure: boolean
  ) => {
    clearEntries();

    if (withFailure) {
      syncFail(id);
      now += MIN_TIME;
      collect();
    }

    refetchOnEvent({ kind: "online" });
    finishCoalescedSet(id, hadFetch, observed, priorUrgent);
    renderClearedSlots();

    if (observed && given(history.refetchOnReconnect, true)) {
      reach.add(
        withFailure
          ? "reconnect refetches a failed entry after a second"
          : "reconnect refetches a cleared entry before set restores it"
      );
    }
  };

  const burst = (step: ActionOf<"burst">) => {
    const id = step.input;
    const entry = cache.get(id);
    const hadFetch = entry?.fetch !== undefined;
    const observed = (entry?.observers.size ?? 0) > 0;

    const priorUrgent = slots.map((slot) => {
      return slot.urgentFetch.get(id);
    });

    switch (step.pattern) {
      case "set then invalidate": {
        sets += 1;
        setData(id, { id, title: `set ${sets}`, rev: 100 + sets });
        invalidate(id);

        if (inAction && (cache.get(id)?.observers.size ?? 0) > 0) {
          reach.add("set and invalidate coalesce in one turn during an Action");
        }

        break;
      }

      case "invalidate then set": {
        const urgent =
          entry !== undefined &&
          !(entry.settled.kind === "data" && entry.settled.removed === true) &&
          (observed || hadFetch);

        invalidate(id);
        finishCoalescedSet(id, hadFetch, urgent, priorUrgent);

        if (inAction && hadFetch && urgent) {
          reach.add("invalidate and set coalesce in one turn during an Action");
        }

        break;
      }

      case "clear, online, then set": {
        burstReconnect(id, hadFetch, observed, priorUrgent, false);
        break;
      }

      case "clear, fail, wait, online, then set": {
        burstReconnect(id, hadFetch, observed, priorUrgent, true);
        break;
      }

      default: {
        break;
      }
    }
  };

  const clientQuery = (step: ActionOf<"client query">) => {
    const id = step.input;
    const entry = build(id);
    const cached = entry.settled;
    const queryStale = given(history.definitionStaleTime, clientStaleTime);
    const age = cached.kind === "data" ? Math.max(0, now - cached.at) : 0;

    const fresh =
      cached.kind === "data" &&
      (cached.removed === true || (cached.invalidated !== true && age < queryStale));

    if (step.mode === "plain") {
      if (fresh) {
        if (cached.removed === true) {
          reach.add("client.query reads a removed observed entry without fetching");
        }

        queryOutcome = { kind: "data", data: cached.data };
      } else {
        fetchEntry(id);
        queryOutcome = { kind: "pending" };
      }

      return;
    }

    const hadFetch = entry.fetch !== undefined;
    const observed = entry.observers.size > 0;

    const priorUrgent = slots.map((slot) => {
      return slot.urgentFetch.get(id);
    });

    if (step.mode === "clear then set") {
      if (fresh) {
        queryOutcome = { kind: "data", data: cached.data };
      } else {
        fetchEntry(id);
        queryOutcome = { kind: "aborted" };

        if (observed) {
          reach.add("client.query aborts when cleared and set while observed");
        }
      }

      clearEntries();
      finishCoalescedSet(id, hadFetch, observed, priorUrgent);
      renderClearedSlots();

      return;
    }

    clearEntries();
    syncFail(id);
    fetchEntry(id);
    remove(id);
    queryOutcome = { kind: "aborted" };

    if (observed) {
      reach.add("client.query aborts when removed after a failure while observed");
    }

    sets += 1;
    setData(id, { id, title: `set ${sets}`, rev: 100 + sets });

    for (const slot of slots) {
      if (
        slot.mounted &&
        slot.observing &&
        slot.inputs.every((entryId) => {
          return entryId === id;
        })
      ) {
        catchUp.push(slot.index, slot.index);

        if (inAction) {
          slot.unknown = true;
        }
      }
    }

    renderClearedSlots();
  };

  const toCache = (step: CacheAction) => {
    switch (step.kind) {
      case "answer": {
        answer(step);
        break;
      }

      case "server edits": {
        const current = server.get(step.input) ?? { title: "", rev: 0 };
        server.set(step.input, {
          title: step.retitle ? `${current.title}+` : current.title,
          rev: current.rev + 1,
        });
        break;
      }

      case "invalidate": {
        const targets = step.scope === "all" ? [...cache.keys()] : [step.scope];

        for (const id of targets) {
          invalidate(id);
        }

        break;
      }

      case "set": {
        sets += 1;
        setData(step.input, { id: step.input, title: `set ${sets}`, rev: 100 + sets });
        break;
      }

      case "remove": {
        remove(step.input);
        break;
      }

      case "clear": {
        clear();
        break;
      }

      case "visibility":
      case "online": {
        refetchOnEvent(step);
        break;
      }

      case "time": {
        now += step.ms;
        collect();
        break;
      }

      case "burst": {
        burst(step);
        break;
      }

      case "client query": {
        clientQuery(step);
        break;
      }

      default: {
        break;
      }
    }
  };

  const peek = (property: Property, slot: SlotModel) => {
    if (!slot.mounted || slot.phase !== "shown" || slot.reads.includes(property)) {
      return;
    }

    const snapshot = JSON.stringify(
      fullResultsOf(slot).map((result) => {
        return result[property];
      })
    );

    slot.peeked.set(property, snapshot);
  };

  const toComponents = (step: ComponentAction) => {
    switch (step.kind) {
      case "toggle both": {
        toggleBoth();
        break;
      }

      case "toggle": {
        const slot = slots[step.slot];

        if (slot !== undefined) {
          toggle(step, slot);
        }

        break;
      }

      case "retry": {
        const slot = slots[step.slot];

        if (slot?.mounted === true && slot.phase === "error") {
          slot.phase = "pending";
          renderSlot(slot, true);
        }

        break;
      }

      case "read": {
        const slot = slots[step.slot];

        if (slot !== undefined) {
          read(step.property, slot);
        }

        break;
      }

      case "peek": {
        const slot = slots[step.slot];

        if (slot !== undefined) {
          peek(step.property, slot);
        }

        break;
      }

      case "switch": {
        const slot = slots[step.slot];

        if (slot?.config.kind === "query") {
          switchEntry(slot, step.resetReads === true);
        }

        break;
      }

      case "select": {
        const slot = slots[step.slot];

        if (slot !== undefined) {
          changeSelect(slot, step.select);
        }

        break;
      }

      case "action starts": {
        startAction();
        break;
      }

      case "action ends": {
        endAction();
        break;
      }

      default: {
        break;
      }
    }
  };

  for (const step of history.actions) {
    const rootRenders = rendersRoot(step);

    if (isCacheAction(step)) {
      toCache(step);
    } else {
      toComponents(step);
    }

    if (rootRenders) {
      renderRoot();
    }

    settle();
    record(step);
  }

  return { steps, reach: [...reach], blocked };
}

// React holds back a render that throws to an Error Boundary while an Action runs, and renders it
// again when the root renders or the Action ends, at a time React decides; those histories are left
// out.
const histories: fc.Arbitrary<History> = generated.filter((history) => {
  return !model(history).blocked;
});

// ---------------------------------------------------------------------------------------------
// The driver

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

interface Call {
  readonly input: Input;
  readonly ordinal: number;
  readonly resolve: (content: Content | undefined) => void;
  readonly reject: (error: Error) => void;
  answered: boolean;
}

interface Recorder {
  readonly commit: (
    slot: number,
    instance: WeakKey,
    token: WeakKey,
    raw: readonly QueryResult<unknown>[],
    properties: readonly Property[],
    values: readonly (readonly unknown[])[],
    keys: readonly string[]
  ) => void;
  readonly loading: (slot: number) => void;
  readonly failed: (slot: number, error: unknown) => void;
}

type Item = QueryEntry<Content, Input> & { readonly select?: (content: Content) => unknown };

const SELECT_THREW = "select threw";

// A result has these properties and no others: only an infinite entry adds fetchNextPage and
// hasNextPage.
const RESULT_KEYS = "data,confirmed,error,isFetching";

const selects = {
  title: (content: Content) => {
    return content.title;
  },
  object: (content: Content) => {
    return { id: content.id };
  },
  strict: (content: Content) => {
    if (content.title.endsWith("+")) {
      throw new Error(SELECT_THREW);
    }

    return content.title;
  },
};

function SingleView({
  slot,
  reads: properties,
  entry,
  recorder,
}: {
  readonly slot: number;
  readonly reads: readonly Property[];
  readonly entry: Item;
  readonly recorder: Recorder;
}): ReactNode {
  // oxlint-disable-next-line react/hook-use-state -- the object tells this mount from a later one at the same place, which useId cannot
  const [instance] = useState(() => {
    return {};
  });

  const result = useQuery(entry);

  const values = properties.map((property) => {
    return result[property];
  });

  const keys = Object.keys(result).join(",");

  useLayoutEffect(() => {
    recorder.commit(slot, instance, result, [result], properties, [values], [keys]);
  });

  return null;
}

const Single = memo(SingleView);

function PairView({
  slot,
  reads: properties,
  entries,
  recorder,
}: {
  readonly slot: number;
  readonly reads: readonly Property[];
  readonly entries: readonly [QueryEntry<Content, Input>, QueryEntry<Content, Input>];
  readonly recorder: Recorder;
}): ReactNode {
  // oxlint-disable-next-line react/hook-use-state -- the object tells this mount from a later one at the same place, which useId cannot
  const [instance] = useState(() => {
    return {};
  });

  const results = useQueries(entries);

  const values = results.map((result) => {
    return properties.map((property) => {
      return result[property];
    });
  });

  const keys = results.map((result) => {
    return Object.keys(result).join(",");
  });

  useLayoutEffect(() => {
    recorder.commit(slot, instance, results, results, properties, values, keys);
  });

  return null;
}

const Pair = memo(PairView);

interface Starter {
  current: ((action: () => Promise<void>) => void) | undefined;
}

// Starts each Action, as SPEC.md's examples do, with useTransition's startTransition.
function Upload({ starterRef }: { readonly starterRef: Starter }): ReactNode {
  const [, startUpload] = useTransition();

  useLayoutEffect(() => {
    starterRef.current = startUpload;
  });

  return null;
}

// Runs `write` in its first commit, after the components of that commit and before they subscribe,
// and optional `after` in useEffect right after they subscribe.
function Writer({
  write,
  after,
}: {
  readonly write: () => void;
  readonly after?: () => void;
}): ReactNode {
  useLayoutEffect(() => {
    write();
  }, [write]);

  useEffect(() => {
    after?.();
  }, [after]);

  return null;
}

function Loading({
  slot,
  recorder,
}: {
  readonly slot: number;
  readonly recorder: Recorder;
}): ReactNode {
  useLayoutEffect(() => {
    recorder.loading(slot);
  });

  return null;
}

function Failed({
  slot,
  error,
  recorder,
}: {
  readonly slot: number;
  readonly error: unknown;
  readonly recorder: Recorder;
}): ReactNode {
  useLayoutEffect(() => {
    recorder.failed(slot, error);
  });

  return null;
}

async function flushMicrotasks(times = 40): Promise<void> {
  if (times > 0) {
    await Promise.resolve();
    await flushMicrotasks(times - 1);
  }
}

interface RenderEvent {
  readonly slot: number;
  readonly kind: "render" | "reappear" | "loading" | "error" | "props";
  readonly instance: number;
  readonly codes: readonly string[];
}

// Numbers each object by when it was first seen.
function numbering(): (value: WeakKey) => number {
  const numbers = new WeakMap<WeakKey, number>();
  let count = 0;

  return (value) => {
    const known = numbers.get(value);

    if (known !== undefined) {
      return known;
    }

    count += 1;
    numbers.set(value, count);

    return count;
  };
}

async function settleReact(): Promise<void> {
  await act(async () => {
    await flushMicrotasks();
  });
  await act(async () => {
    vi.advanceTimersByTime(0);
    await flushMicrotasks();
  });
}

interface ItemOptions {
  readonly fn: (id: Input) => Content | Promise<Content>;
  staleTime?: number;
  gcTime?: number;
}

interface ClientQueries {
  staleTime?: number;
  refetchOnWindowFocus?: boolean;
  refetchOnReconnect?: boolean;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

let runs = 0;

async function render(
  history: History,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  runs += 1;
  const calls: Call[] = [];
  const labels = new WeakMap<object, string>();

  const server = new Map<Input, { title: string; rev: number }>([
    [1, { title: "a", rev: 1 }],
    [2, { title: "b", rev: 1 }],
  ]);

  let sets = 0;
  let syncFailInput: Input | undefined;

  const contentOf = (id: Input): Content => {
    const current = server.get(id) ?? { title: "", rev: 0 };

    return { id, title: current.title, rev: current.rev };
  };

  const item: ItemOptions = {
    fn: (id): Content | Promise<Content> => {
      const ordinal =
        calls.filter((call) => {
          return call.input === id;
        }).length + 1;

      if (syncFailInput === id) {
        const error = new Error(`${id}#${ordinal}`);
        labels.set(error, error.message);
        calls.push({ input: id, ordinal, resolve: () => {}, reject: () => {}, answered: true });

        throw error;
      }

      const { promise, resolve, reject } = Promise.withResolvers<Content>();

      // SAFETY: fn's type says it always gives data; the history also answers undefined, which the
      // library must treat as a failure.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const answer = resolve as (content: Content | undefined) => void;
      calls.push({ input: id, ordinal, resolve: answer, reject, answered: false });

      return promise;
    },
  };

  if (history.definitionStaleTime !== "absent") {
    item.staleTime = history.definitionStaleTime;
  }

  if (history.gcTime !== "absent") {
    item.gcTime = history.gcTime;
  }

  const items = defineQueries(`oracle-delivery-${runs}`, { item });
  const queries: ClientQueries = {};

  if (history.clientStaleTime !== "absent") {
    queries.staleTime = history.clientStaleTime;
  }

  if (history.refetchOnWindowFocus !== "absent") {
    queries.refetchOnWindowFocus = history.refetchOnWindowFocus;
  }

  if (history.refetchOnReconnect !== "absent") {
    queries.refetchOnReconnect = history.refetchOnReconnect;
  }

  const options = { queries };

  const client: QueryClient = createTestClient(options);
  let made = 0;

  // The provider makes its client once in the browser: a second call gives a client without the
  // cache.
  const makeClient = () => {
    made += 1;

    return made === 1 ? client : createTestClient(options);
  };

  // The error's own object, by name; fn's undefined result is the library's own error.
  const labelOf = (error: unknown): string => {
    if (!isObject(error)) {
      return `not an error: ${String(error)}`;
    }

    const label = labels.get(error);

    if (label !== undefined) {
      return label;
    }

    if (error instanceof Error && error.message === SELECT_THREW) {
      return "select";
    }

    return error instanceof Error && error.message.endsWith("returned undefined")
      ? "undefined"
      : "another error";
  };

  const viewOf = (properties: readonly Property[], values: readonly unknown[]): ResultView => {
    return Object.fromEntries(
      properties.map((property, index) => {
        const value = values[index];

        if (property === "error") {
          return [property, value === undefined ? null : labelOf(value)] as const;
        }

        return [property, property === "isFetching" ? value : structuredClone(value)] as const;
      })
    );
  };

  const latest = new Map<number, View>();
  const committed = new Map<number, readonly QueryResult<unknown>[]>();
  const instanceOf = numbering();
  const tokens = new WeakSet();
  const identityOf = numbering();
  let events: RenderEvent[] = [];

  const codeOf = (value: unknown): string => {
    return isObject(value) ? `#${identityOf(value)}` : `=${String(value)}`;
  };

  const recorder: Recorder = {
    commit: (slot, instance, token, raw, properties, values, keys) => {
      if (
        keys.some((key) => {
          return key !== RESULT_KEYS;
        })
      ) {
        observe("keys", keys);
      }

      const known = tokens.has(token);
      tokens.add(token);
      committed.set(slot, raw);

      events.push({
        slot,
        kind: known ? "reappear" : "render",
        instance: instanceOf(instance),
        codes: values.flat().map(codeOf),
      });

      latest.set(slot, {
        status: "shown",
        results: values.map((result) => {
          return viewOf(properties, result);
        }),
      });
    },
    loading: (slot) => {
      committed.delete(slot);
      events.push({ slot, kind: "loading", instance: 0, codes: [] });
      latest.set(slot, { status: "loading" });
    },
    failed: (slot, error) => {
      committed.delete(slot);
      events.push({ slot, kind: "error", instance: 0, codes: [] });
      latest.set(slot, { status: "error", error: labelOf(error) });
    },
  };

  const selectCalls = [0, 0];

  const countedSelects = history.slots.map((_, slot) => {
    return {
      title: (content: Content) => {
        selectCalls[slot] = (selectCalls[slot] ?? 0) + 1;

        return selects.title(content);
      },
      object: (content: Content) => {
        selectCalls[slot] = (selectCalls[slot] ?? 0) + 1;

        return selects.object(content);
      },
      strict: (content: Content) => {
        selectCalls[slot] = (selectCalls[slot] ?? 0) + 1;

        return selects.strict(content);
      },
    };
  });

  const selecteds: SelectName[] = history.slots.map((config) => {
    return config.select;
  });

  const entryOf = (slot: number, id: Input): Item => {
    const config = history.slots[slot];
    const entry = items.item(id);

    const timed =
      config === undefined || config.staleTime === "absent"
        ? entry
        : { ...entry, staleTime: config.staleTime };

    const name = selecteds[slot] ?? "none";
    const select = name === "none" ? undefined : countedSelects[slot]?.[name];

    return select === undefined ? timed : { ...timed, select };
  };

  const reading = history.slots.map((config) => {
    return config.reads;
  });

  const inputs: Input[] = history.slots.map((config) => {
    return config.kind === "query" ? config.input : 1;
  });

  const entries = history.slots.map((config, slot) => {
    return config.kind === "queries"
      ? [entryOf(slot, 1), entryOf(slot, 2)]
      : [entryOf(slot, config.input)];
  });

  // One element per slot, made again only when what it reads changes: a render of the root does
  // not render it again.
  const elementOf = (slot: number) => {
    const config = history.slots[slot];
    const [first, second] = entries[slot] ?? [];
    const properties = reading[slot] ?? [];

    if (first === undefined || config === undefined) {
      return null;
    }

    return second === undefined ? (
      <Single slot={slot} reads={properties} entry={first} recorder={recorder} />
    ) : (
      <Pair slot={slot} reads={properties} entries={[first, second]} recorder={recorder} />
    );
  };

  const contents = history.slots.map((_, slot) => {
    return elementOf(slot);
  });

  const mounted = history.slots.map((config) => {
    return config.mounted;
  });

  const resets = [0, 0];
  const writers: ReactNode[] = [null, null];
  const starterRef: Starter = { current: undefined };
  const upload = <Upload starterRef={starterRef} />;
  let visibility: DocumentVisibilityState = "visible";

  const visibilityState = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => {
    return visibility;
  });

  const tree = () => {
    return (
      <QueryProvider client={history.provider === "function" ? makeClient : client}>
        {contents.map((content, slot) => {
          return mounted[slot] === true ? (
            <Fragment key={slot}>
              <ErrorBoundary
                resetKeys={[resets[slot]]}
                fallbackRender={({ error }) => {
                  return <Failed slot={slot} error={error} recorder={recorder} />;
                }}
              >
                <Suspense fallback={<Loading slot={slot} recorder={recorder} />}>
                  {content}
                </Suspense>
              </ErrorBoundary>
              {writers[slot]}
            </Fragment>
          ) : null;
        })}
        {upload}
      </QueryProvider>
    );
  };

  const container = document.createElement("div");
  document.body.append(container);
  let root: Root | undefined;
  let deferred: PromiseWithResolvers<undefined> | undefined;
  let queryOutcome: QueryOutcome | undefined;
  let freezeQueryOutcome: (() => void) | undefined;

  const show = () => {
    freezeQueryOutcome?.();
    freezeQueryOutcome = undefined;

    const views = history.slots.map((_, slot) => {
      return mounted[slot] === true
        ? (latest.get(slot) ?? { status: "nothing" })
        : { status: "unmounted" };
    });

    const asked = [1, 2].map((id) => {
      return calls.filter((call) => {
        return call.input === id;
      }).length;
    });

    const stepRecord =
      queryOutcome === undefined
        ? { views, asked, events, selectCalls: [selectCalls[0] ?? 0, selectCalls[1] ?? 0] }
        : {
            views,
            asked,
            events,
            selectCalls: [selectCalls[0] ?? 0, selectCalls[1] ?? 0],
            queryOutcome,
          };

    observe("step", stepRecord);
    events = [];
    selectCalls[0] = 0;
    selectCalls[1] = 0;
    queryOutcome = undefined;
  };

  try {
    for (const id of history.seeds) {
      client.set(items.item(id), contentOf(id));
    }

    root = createRoot(container, {
      onCaughtError: () => {
        // The Error Boundary shows it.
      },
    });
    const created = root;

    await act(async () => {
      created.render(tree());
      await flushMicrotasks();
    });
    await settleReact();
    show();

    const answer = (step: ActionOf<"answer">) => {
      const call = calls.find((candidate) => {
        return candidate.input === step.input && !candidate.answered;
      });

      if (call === undefined) {
        return;
      }

      call.answered = true;

      if (step.result === "data") {
        call.resolve(contentOf(step.input));
      } else if (step.result === "undefined") {
        call.resolve(undefined);
      } else {
        const error = new Error(`${step.input}#${call.ordinal}`);
        labels.set(error, error.message);
        call.reject(error);
      }
    };

    const setNext = (id: Input) => {
      sets += 1;
      client.set(items.item(id), { id, title: `set ${sets}`, rev: 100 + sets });
    };

    const observeQuery = async (promise: Promise<Content>, isFrozen: () => boolean) => {
      try {
        const data = await promise;

        if (!isFrozen()) {
          queryOutcome = { kind: "data", data: structuredClone(data) };
        }
      } catch (error) {
        if (!isFrozen()) {
          queryOutcome = isAbortError(error)
            ? { kind: "aborted" }
            : { kind: "error", message: labelOf(error) };
        }
      }
    };

    const trackQuery = (promise: Promise<Content>) => {
      let frozen = false;
      queryOutcome = { kind: "pending" };
      freezeQueryOutcome = () => {
        frozen = true;
      };

      void observeQuery(promise, () => {
        return frozen;
      });
    };

    const driveBurst = (step: ActionOf<"burst">) => {
      switch (step.pattern) {
        case "set then invalidate": {
          setNext(step.input);
          void client.invalidate(items.item(step.input));
          break;
        }

        case "invalidate then set": {
          void client.invalidate(items.item(step.input));
          setNext(step.input);
          break;
        }

        case "clear, online, then set": {
          client.clear();
          window.dispatchEvent(new Event("online"));
          setNext(step.input);
          break;
        }

        case "clear, fail, wait, online, then set": {
          client.clear();
          syncFailInput = step.input;
          void client.query(items.item(step.input)).catch(() => {});
          syncFailInput = undefined;
          vi.advanceTimersByTime(MIN_TIME);
          window.dispatchEvent(new Event("online"));
          setNext(step.input);
          break;
        }

        default: {
          break;
        }
      }
    };

    const finishRemoveQuery = async (id: Input) => {
      await flushMicrotasks(5);
      freezeQueryOutcome?.();
      freezeQueryOutcome = undefined;
      setNext(id);
    };

    const driveClientQuery = (step: ActionOf<"client query">): Promise<void> | undefined => {
      if (step.mode === "plain") {
        trackQuery(client.query(items.item(step.input)));

        return undefined;
      }

      if (step.mode === "clear then set") {
        trackQuery(client.query(items.item(step.input)));
        client.clear();
        setNext(step.input);

        return undefined;
      }

      client.clear();
      syncFailInput = step.input;
      void client.query(items.item(step.input)).catch(() => {});
      syncFailInput = undefined;
      trackQuery(client.query(items.item(step.input)));
      client.remove(items.item(step.input));

      return finishRemoveQuery(step.input);
    };

    const toCache = (step: CacheAction): Promise<void> | undefined => {
      switch (step.kind) {
        case "answer": {
          answer(step);

          return undefined;
        }

        case "server edits": {
          const current = server.get(step.input) ?? { title: "", rev: 0 };
          server.set(step.input, {
            title: step.retitle ? `${current.title}+` : current.title,
            rev: current.rev + 1,
          });

          return undefined;
        }

        case "invalidate": {
          void client.invalidate(step.scope === "all" ? undefined : items.item(step.scope));

          return undefined;
        }

        case "set": {
          setNext(step.input);

          return undefined;
        }

        case "remove": {
          client.remove(items.item(step.input));

          return undefined;
        }

        case "clear": {
          client.clear();

          return undefined;
        }

        case "visibility": {
          visibility = step.state;
          document.dispatchEvent(new Event("visibilitychange"));
          visibility = "visible";

          return undefined;
        }

        case "online": {
          window.dispatchEvent(new Event("online"));

          return undefined;
        }

        case "time": {
          vi.advanceTimersByTime(step.ms);

          return undefined;
        }

        case "burst": {
          driveBurst(step);

          return undefined;
        }

        case "client query": {
          return driveClientQuery(step);
        }

        default: {
          return undefined;
        }
      }
    };

    const toggle = (step: ActionOf<"toggle">) => {
      mounted[step.slot] = mounted[step.slot] !== true;

      if (mounted[step.slot] !== true) {
        latest.delete(step.slot);
        committed.delete(step.slot);
      }

      const first = inputs[step.slot] ?? 1;

      const write = () => {
        if (step.write === "set") {
          setNext(first);
        } else if (step.write === "invalidate") {
          void client.invalidate(items.item(first));
        } else if (step.write === "remove then set") {
          client.remove(items.item(first));
        }
      };

      if (mounted[step.slot] !== true) {
        writers[step.slot] = null;
      } else if (step.write === "remove then set") {
        writers[step.slot] = (
          <Writer
            write={write}
            after={() => {
              setNext(first);
            }}
          />
        );
      } else {
        writers[step.slot] = <Writer write={write} />;
      }

      created.render(tree());
    };

    const toggleBoth = () => {
      for (const slot of [0, 1]) {
        mounted[slot] = mounted[slot] !== true;
        writers[slot] = null;

        if (!mounted[slot]) {
          latest.delete(slot);
          committed.delete(slot);
        }
      }

      created.render(tree());
    };

    const switchEntry = (step: ActionOf<"switch">) => {
      const config = history.slots[step.slot];

      if (config?.kind !== "query") {
        return;
      }

      const next: Input = inputs[step.slot] === 1 ? 2 : 1;
      inputs[step.slot] = next;

      if (step.resetReads === true) {
        reading[step.slot] = config.reads;
      }

      entries[step.slot] = [entryOf(step.slot, next)];
      contents[step.slot] = elementOf(step.slot);
      events.push({ slot: step.slot, kind: "props", instance: 0, codes: [] });
      created.render(tree());
    };

    const changeSelect = (step: ActionOf<"select">) => {
      const config = history.slots[step.slot];

      if (config?.kind !== "query" || selecteds[step.slot] === step.select) {
        return;
      }

      selecteds[step.slot] = step.select;
      entries[step.slot] = [entryOf(step.slot, inputs[step.slot] ?? 1)];
      contents[step.slot] = elementOf(step.slot);
      events.push({ slot: step.slot, kind: "props", instance: 0, codes: [] });
      created.render(tree());
    };

    const read = (step: ActionOf<"read">) => {
      const properties = reading[step.slot] ?? [];

      if (properties.includes(step.property)) {
        return;
      }

      reading[step.slot] = PROPERTIES.filter((property) => {
        return property === step.property || properties.includes(property);
      });
      contents[step.slot] = elementOf(step.slot);
      events.push({ slot: step.slot, kind: "props", instance: 0, codes: [] });
      created.render(tree());
    };

    const toComponents = (step: ComponentAction) => {
      switch (step.kind) {
        case "toggle": {
          toggle(step);
          break;
        }

        case "toggle both": {
          toggleBoth();
          break;
        }

        case "retry": {
          resets[step.slot] = (resets[step.slot] ?? 0) + 1;
          created.render(tree());
          break;
        }

        case "switch": {
          switchEntry(step);
          break;
        }

        case "select": {
          changeSelect(step);
          break;
        }

        case "read": {
          read(step);
          break;
        }

        case "peek": {
          const results = committed.get(step.slot);

          if (results !== undefined) {
            // Read the getter outside render so React Compiler cannot hoist it into render.
            results.map((result) => {
              return result[step.property];
            });
          }

          break;
        }

        case "action starts": {
          if (deferred === undefined) {
            const open = Promise.withResolvers<undefined>();
            deferred = open;
            starterRef.current?.(async () => {
              await open.promise;
            });
          }

          break;
        }

        case "action ends": {
          deferred?.resolve(undefined);
          deferred = undefined;
          break;
        }

        default: {
          break;
        }
      }
    };

    await inOrder(history.actions.values(), async (step) => {
      await act(async () => {
        if (isCacheAction(step)) {
          const pending = toCache(step);

          if (pending !== undefined) {
            await pending;
          }
        } else {
          toComponents(step);
        }

        await flushMicrotasks();
      });
      await settleReact();
      show();
    });
  } catch (error) {
    observe("crash", String(error));
  } finally {
    const created = root;

    await act(async () => {
      deferred?.resolve(undefined);
      await flushMicrotasks();
      created?.unmount();
      await flushMicrotasks();
    });
    visibilityState.mockRestore();
    container.remove();
    client.clear();
  }
}

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(T0);

  try {
    await render(history, observe);
  } catch (error) {
    observe("crash", String(error));
  } finally {
    vi.useRealTimers();
  }
}

// ---------------------------------------------------------------------------------------------
// The checks

const SHOWN = "shown";
const HELD = "held";
const FETCHES = "fetches";
const RENDERS = "renders";
const SHARED = "shared";

interface ObservedView {
  readonly status: string;
  readonly results?: readonly ResultView[];
}

// What the driver observes at each step.
interface ObservedStep {
  readonly views: readonly ObservedView[];
  readonly asked: readonly number[];
  readonly events: readonly RenderEvent[];
  readonly selectCalls?: readonly number[];
  readonly queryOutcome?: QueryOutcome;
}

function isObservedStep(value: unknown): value is ObservedStep {
  return isObject(value);
}

function stepsOf(observations: readonly Observation[]): ObservedStep[] {
  return observations.flatMap((observation) => {
    return observation.checkpoint === "step" && isObservedStep(observation.value)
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

function where(index: number): string {
  return index === 0 ? "after the first render" : `after action ${index - 1}`;
}

// The owed view and the seen one, each without what is not owed.
interface Comparison {
  readonly owedView: unknown;
  readonly seenView: unknown;
}

function comparable(
  view: View,
  seen: ObservedView | undefined,
  unchecked: readonly (readonly Property[])[]
): Comparison {
  if (view.status !== "shown") {
    return { owedView: view, seenView: seen };
  }

  if (view.results === undefined) {
    return { owedView: { status: "shown" }, seenView: { status: seen?.status } };
  }

  return {
    owedView: { status: "shown", results: view.results },
    seenView: {
      status: seen?.status,
      results: seen?.results?.map((result, index) => {
        const skipped = unchecked[index] ?? [];

        return Object.fromEntries(
          Object.entries(result).filter(([property]) => {
            return !skipped.some((candidate) => {
              return candidate === property;
            });
          })
        );
      }),
    },
  };
}

function compareViews(law: string, during: boolean) {
  return (_: History, observations: readonly Observation[], expected: Expected): Verdict => {
    const crash = crashed(observations, law);

    if (crash !== undefined) {
      return crash;
    }

    const keys = observations.find((observation) => {
      return observation.checkpoint === "keys";
    });

    if (keys !== undefined && !during) {
      return violation("keys", "a result has other properties", law, {
        actual: keys.value,
        expected: RESULT_KEYS,
      });
    }

    const actual = stepsOf(observations);

    for (const [index, owed] of expected.steps.entries()) {
      if (owed.action !== during) {
        continue;
      }

      const views = actual[index]?.views;

      for (const [slot, view] of owed.views.entries()) {
        if (view === undefined) {
          continue;
        }

        const seen = views?.[slot];
        const unchecked = view.status === "shown" ? (view.unchecked ?? []) : [];
        const { owedView, seenView } = comparable(view, seen, unchecked);

        const verdict = differs(
          "step",
          law,
          seenView,
          owedView,
          `component ${slot} ${where(index)}`
        );

        if (verdict !== undefined) {
          return verdict;
        }
      }
    }

    return pass;
  };
}

function checkFetches(
  _: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const crash = crashed(observations, FETCHES);

  if (crash !== undefined) {
    return crash;
  }

  const actual = stepsOf(observations);

  for (const [index, owed] of expected.steps.entries()) {
    const verdict = differs(
      "step",
      FETCHES,
      actual[index]?.asked,
      owed.asked,
      `fetches of entries 1 and 2 ${where(index)}`
    );

    if (verdict !== undefined) {
      return verdict;
    }

    if (owed.queryOutcome !== undefined) {
      const outcomeVerdict = differs(
        "step",
        FETCHES,
        actual[index]?.queryOutcome,
        owed.queryOutcome,
        `client.query outcome ${where(index)}`
      );

      if (outcomeVerdict !== undefined) {
        return outcomeVerdict;
      }
    }
  }

  return pass;
}

interface Committed {
  readonly instance: number;
  readonly codes: string;
  fallback: boolean;
  props: boolean;
}

function checkSelectReuse(steps: readonly ObservedStep[], expected: Expected): Verdict {
  const selectRuns = new Map<number, { readonly key: string; calls: number }>();

  for (const [index, step] of steps.entries()) {
    for (const event of step.events) {
      if (event.kind === "loading" || event.kind === "error" || event.kind === "reappear") {
        selectRuns.delete(event.slot);
      }
    }

    for (const [slot, key] of (expected.steps[index]?.selectKeys ?? []).entries()) {
      if (key === undefined) {
        selectRuns.delete(slot);
        continue;
      }

      const run = selectRuns.get(slot);

      if (run?.key === key) {
        run.calls += step.selectCalls?.[slot] ?? 0;

        if (run.calls > 2) {
          return violation(
            "step",
            `component ${slot} ran select ${run.calls} times ${where(index)} while data and select did not change`,
            RENDERS,
            {
              actual: { slot, selectCalls: run.calls },
              expected: { slot, selectCalls: "at most 2" },
            }
          );
        }
      } else {
        selectRuns.set(slot, { key, calls: 0 });
      }
    }
  }

  return pass;
}

function checkRenders(
  _: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const crash = crashed(observations, RENDERS);

  if (crash !== undefined) {
    return crash;
  }

  const steps = stepsOf(observations);
  const last = new Map<number, Committed>();

  for (const [index, step] of steps.entries()) {
    const catchUp = [...(expected.steps[index]?.catchUp ?? [])];

    const takeCatchUp = (slot: number) => {
      const position = catchUp.indexOf(slot);

      if (position === -1) {
        return false;
      }

      catchUp.splice(position, 1);

      return true;
    };

    for (const event of step.events) {
      const previous = last.get(event.slot);

      if (event.kind === "props") {
        if (previous !== undefined) {
          previous.props = true;
        }

        continue;
      }

      if (event.kind === "loading" || event.kind === "error") {
        if (previous !== undefined) {
          previous.fallback = true;
        }

        continue;
      }

      const codes = event.codes.join(" ");

      if (
        event.kind === "render" &&
        previous?.instance === event.instance &&
        !previous.fallback &&
        !previous.props &&
        previous.codes === codes &&
        !takeCatchUp(event.slot)
      ) {
        return violation(
          "step",
          `component ${event.slot} rendered ${where(index)} with nothing it read changed`,
          RENDERS,
          {
            actual: { slot: event.slot, read: codes },
            expected: { slot: event.slot, read: "a changed value" },
          }
        );
      }

      last.set(event.slot, { instance: event.instance, codes, fallback: false, props: false });
    }
  }

  return checkSelectReuse(steps, expected);
}

// Each value a step ends showing, per entry and property, in the order of the render's codes.
function valuesOf(view: ObservedView | undefined): string[] | undefined {
  return view?.status === "shown" && view.results !== undefined
    ? view.results.flatMap((result) => {
        return Object.values(result).map((value) => {
          return JSON.stringify(value);
        });
      })
    : undefined;
}

interface ShownValues {
  readonly instance: number;
  readonly values: readonly string[];
  readonly codes: readonly string[];
}

// A relation the observations check alone: a value equal to the one the component showed before
// is the same object, unless its fallback, another entry, or a remount came between.
function checkShared(_: History, observations: readonly Observation[]): Verdict {
  const crash = crashed(observations, SHARED);

  if (crash !== undefined) {
    return crash;
  }

  const shown = new Map<number, ShownValues>();

  for (const [index, step] of stepsOf(observations).entries()) {
    const committed = new Map<number, RenderEvent>();

    for (const event of step.events) {
      if (event.kind === "render" || event.kind === "reappear") {
        committed.set(event.slot, event);
      } else {
        shown.delete(event.slot);
        committed.delete(event.slot);
      }
    }

    for (const [slot, event] of committed) {
      const values = valuesOf(step.views[slot]);
      const previous = shown.get(slot);

      const changed =
        previous?.instance === event.instance && values !== undefined
          ? event.codes.findIndex((code, position) => {
              return (
                code.startsWith("#") &&
                values[position] === previous.values[position] &&
                code !== previous.codes[position]
              );
            })
          : -1;

      if (changed !== -1) {
        return violation(
          "step",
          `component ${slot} shows ${where(index)} a new object for a value equal to the one it showed`,
          SHARED,
          {
            actual: { slot, value: values?.[changed], object: event.codes[changed] },
            expected: { slot, value: values?.[changed], object: previous?.codes[changed] },
          }
        );
      }

      shown.set(slot, { instance: event.instance, values: values ?? [], codes: event.codes });
    }
  }

  return pass;
}

// A component that mounts showing its data commits it without its fallback first. A mount whose
// writer sets the data in its first commit had no data when it rendered.
function checkMount(
  history: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const crash = crashed(observations, SHOWN);

  if (crash !== undefined) {
    return crash;
  }

  for (const [index, step] of stepsOf(observations).entries()) {
    const done = history.actions[index - 1];

    const written =
      done?.kind === "toggle" && (done.write === "set" || done.write === "remove then set");

    const owed = written ? [] : (expected.steps[index]?.views ?? []);
    const before = index === 0 ? [] : (expected.steps[index - 1]?.views ?? []);

    const fallback = step.events.find((event) => {
      const mounting = index === 0 || before[event.slot]?.status === "unmounted";

      return event.kind === "loading" && mounting && owed[event.slot]?.status === "shown";
    });

    if (fallback !== undefined) {
      return violation(
        "step",
        `component ${fallback.slot} showed its fallback ${where(index)} as it mounted with data`,
        SHOWN,
        { actual: { slot: fallback.slot, fallback: true }, expected: { slot: fallback.slot } }
      );
    }
  }

  return pass;
}

// The Shown law: the views once no Action runs, and no fallback as a component mounts with data.
function checkShown(
  history: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const verdict = compareViews(SHOWN, false)(history, observations, expected);

  return verdict === pass ? checkMount(history, observations, expected) : verdict;
}

// ---------------------------------------------------------------------------------------------
// Reach

const STATES = [
  "an Action holds a change",
  "a fetch starts during an Action",
  "clear() during an Action",
  "a component mounts during an Action",
  "a component commits during an Action",
  "an Error Boundary shows a failure",
  "a retry within a second throws again",
  "a failure a second old is fetched again",
  "a failure no component shows is invalidated",
  "stale on mount",
  "focus or reconnect refetches",
  "an entry is collected",
  "a removed entry is dropped",
  "a shown entry is removed",
  "an entry a component waits on is removed",
  "a refetch fails with data",
  "useQueries waits on its second entry",
  "useQueries throws while it waits on another entry",
  "an aborted fetch's answer is dropped",
  "a component starts reading",
  "a component starts reading during an Action",
  "the cache changes between a render and its mount",
  "a component switches entries",
  "a component switches entries during an Action",
  "a component mounts a removed entry",
  "invalidated data is fetched on mount",
  "two components mount at once",
  "two components mount at once during an Action",
  "a fetch starts between a render and its mount during an Action",
  "a fetch ends between a render and its mount",
  "a fetch ends between a render and its mount during an Action",
  "a component starts reading isFetching during an Action while a fetch runs",
  "select throws in a render",
  "select throws for new data",
  "a property read after commit changes",
  "a component changes select",
  "select is reused for unchanged data",
  "a component returns to an entry with fewer reads",
  "an entry is removed between a render and its mount",
  "set and invalidate coalesce in one turn during an Action",
  "invalidate and set coalesce in one turn during an Action",
  "reconnect refetches a cleared entry before set restores it",
  "reconnect refetches a failed entry after a second",
  "client.query reads a removed observed entry without fetching",
  "client.query aborts when cleared and set while observed",
  "client.query aborts when removed after a failure while observed",
] as const;

const shownSlot = (overrides: Partial<SlotConfig> = {}): SlotConfig => {
  return {
    kind: "query",
    input: 1,
    reads: [...PROPERTIES],
    staleTime: "absent",
    select: "none",
    mounted: true,
    ...overrides,
  };
};

const base: History = {
  provider: "client",
  clientStaleTime: "absent",
  definitionStaleTime: "absent",
  gcTime: 3000,
  refetchOnWindowFocus: "absent",
  refetchOnReconnect: "absent",
  seeds: [1, 2],
  slots: [shownSlot(), shownSlot({ input: 2, mounted: false })],
  actions: [],
};

const answer = (id: Input, result: "data" | "failure" | "undefined" = "data"): Action => {
  return { kind: "answer", input: id, result };
};

const constructed = [
  {
    name: "a refetch during an Action",
    enters: ["an Action holds a change", "a fetch starts during an Action"],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "action starts" },
          { kind: "server edits", input: 1, retitle: true },
          { kind: "invalidate", scope: 1 },
          answer(1),
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "clear() during an Action",
    enters: ["clear() during an Action"],
    build: (): History => {
      return {
        ...base,
        actions: [{ kind: "action starts" }, { kind: "clear" }, answer(1), { kind: "action ends" }],
      };
    },
  },
  {
    name: "a component mounts during an Action",
    enters: [
      "a component mounts during an Action",
      "a component commits during an Action",
      "stale on mount",
    ],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "time", ms: 2500 },
          { kind: "action starts" },
          { kind: "toggle", slot: 1, write: "none" },
          answer(2),
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a first fetch fails, then a retry",
    enters: [
      "an Error Boundary shows a failure",
      "a retry within a second throws again",
      "a failure a second old is fetched again",
    ],
    build: (): History => {
      return {
        ...base,
        seeds: [],
        actions: [
          answer(1, "failure"),
          { kind: "retry", slot: 0 },
          { kind: "time", ms: 1000 },
          { kind: "retry", slot: 0 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "a failure is invalidated before a retry",
    enters: ["a failure no component shows is invalidated"],
    build: (): History => {
      return {
        ...base,
        seeds: [],
        actions: [
          answer(1, "undefined"),
          { kind: "invalidate", scope: 1 },
          { kind: "retry", slot: 0 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "focus and reconnect after the data goes stale",
    enters: ["focus or reconnect refetches", "a refetch fails with data"],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "time", ms: 1000 },
          { kind: "visibility", state: "hidden" },
          { kind: "visibility", state: "visible" },
          answer(1, "failure"),
          { kind: "online" },
          answer(1),
        ],
      };
    },
  },
  {
    name: "an unmounted entry is collected, and a removed one dropped",
    enters: ["an entry is collected", "a removed entry is dropped", "a shown entry is removed"],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "toggle", slot: 1, write: "none" },
          { kind: "toggle", slot: 1, write: "none" },
          { kind: "time", ms: 6000 },
          { kind: "remove", input: 1 },
          { kind: "toggle", slot: 0, write: "none" },
          { kind: "toggle", slot: 0, write: "none" },
          { kind: "toggle", slot: 1, write: "none" },
        ],
      };
    },
  },
  {
    name: "useQueries waits on its second entry, and an aborted answer arrives",
    enters: ["useQueries waits on its second entry", "an aborted fetch's answer is dropped"],
    build: (): History => {
      return {
        ...base,
        seeds: [1],
        slots: [shownSlot({ mounted: false }), shownSlot({ kind: "queries" })],
        actions: [{ kind: "invalidate", scope: 2 }, answer(2), answer(2)],
      };
    },
  },
  {
    name: "useQueries throws for its second entry while it waits on its first",
    enters: ["useQueries throws while it waits on another entry"],
    build: (): History => {
      return {
        ...base,
        seeds: [1],
        slots: [shownSlot({ mounted: false }), shownSlot({ kind: "queries" })],
        actions: [answer(2), { kind: "clear" }, answer(2, "undefined")],
      };
    },
  },
  {
    name: "a component starts reading the error, and isFetching during an Action",
    enters: [
      "a component starts reading",
      "a component starts reading during an Action",
      "a component starts reading isFetching during an Action while a fetch runs",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [shownSlot({ reads: ["data"] }), shownSlot({ input: 2, mounted: false })],
        actions: [
          { kind: "invalidate", scope: 1 },
          answer(1, "failure"),
          { kind: "read", slot: 0, property: "error" },
          { kind: "action starts" },
          { kind: "invalidate", scope: 1 },
          { kind: "read", slot: 0, property: "isFetching" },
          answer(1),
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "the cache changes between a render and its mount, and a staleTime from the definition",
    enters: ["the cache changes between a render and its mount"],
    build: (): History => {
      return {
        ...base,
        provider: "function",
        definitionStaleTime: 2000,
        actions: [
          { kind: "time", ms: 1000 },
          { kind: "toggle", slot: 1, write: "none" },
          { kind: "toggle", slot: 1, write: "none" },
          { kind: "toggle", slot: 1, write: "set" },
          { kind: "action starts" },
          { kind: "toggle", slot: 1, write: "none" },
          { kind: "toggle", slot: 1, write: "invalidate" },
          { kind: "action ends" },
          { kind: "visibility", state: "visible" },
        ],
      };
    },
  },
  {
    name: "a component switches entries, to one without data and back",
    enters: ["a component switches entries", "a component switches entries during an Action"],
    build: (): History => {
      return {
        ...base,
        seeds: [1],
        actions: [
          { kind: "switch", slot: 0 },
          { kind: "invalidate", scope: 1 },
          answer(2),
          answer(1),
          { kind: "switch", slot: 0 },
          { kind: "action starts" },
          { kind: "switch", slot: 0 },
          { kind: "set", input: 2 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a second component mounts a removed entry, which set then revives",
    enters: ["a component mounts a removed entry"],
    build: (): History => {
      return {
        ...base,
        slots: [shownSlot(), shownSlot({ mounted: false })],
        actions: [
          { kind: "remove", input: 1 },
          { kind: "time", ms: 1000 },
          { kind: "toggle", slot: 1, write: "none" },
          { kind: "visibility", state: "visible" },
          { kind: "invalidate", scope: 1 },
          { kind: "set", input: 1 },
          { kind: "invalidate", scope: 1 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "clear() while an entry is shown, and remove before its fetch answers",
    enters: ["an entry a component waits on is removed"],
    build: (): History => {
      return {
        ...base,
        actions: [{ kind: "clear" }, { kind: "remove", input: 1 }, answer(1), answer(1)],
      };
    },
  },
  {
    name: "remove ends a fetch while an Action runs",
    enters: ["a shown entry is removed", "an Action holds a change"],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "action starts" },
          { kind: "invalidate", scope: 1 },
          { kind: "remove", input: 1 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a refetch fails while an Action runs",
    enters: ["an Action holds a change"],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "action starts" },
          { kind: "invalidate", scope: 1 },
          answer(1, "failure"),
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "focus and reconnect turned off",
    enters: ["an Action holds a change"],
    build: (): History => {
      return {
        ...base,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        actions: [
          { kind: "time", ms: 1000 },
          { kind: "visibility", state: "visible" },
          { kind: "online" },
          { kind: "action starts" },
          { kind: "set", input: 1 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "the client's staleTime",
    enters: ["a component mounts during an Action"],
    build: (): History => {
      return {
        ...base,
        clientStaleTime: Infinity,
        actions: [
          { kind: "time", ms: 6000 },
          { kind: "visibility", state: "visible" },
          { kind: "action starts" },
          { kind: "toggle", slot: 1, write: "none" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a refetch after invalidate fails, and a new component fetches again",
    enters: ["a refetch fails with data", "invalidated data is fetched on mount"],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        slots: [shownSlot(), shownSlot({ mounted: false })],
        actions: [
          { kind: "invalidate", scope: 1 },
          answer(1, "failure"),
          { kind: "toggle", slot: 1, write: "none" },
        ],
      };
    },
  },
  {
    name: "a dropped entry's timer does not reach the entry made after it",
    enters: ["a shown entry is removed"],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        slots: [shownSlot({ mounted: false }), shownSlot({ input: 2, mounted: false })],
        actions: [
          { kind: "remove", input: 1 },
          { kind: "clear" },
          { kind: "toggle", slot: 0, write: "none" },
          answer(1),
          { kind: "toggle", slot: 1, write: "none" },
          answer(2),
          { kind: "time", ms: 6000 },
          { kind: "invalidate", scope: "all" },
          { kind: "remove", input: 1 },
        ],
      };
    },
  },
  {
    name: "a write restarts the timer, and a shown or fetching entry is never collected",
    enters: ["an entry is collected", "a failure a second old is fetched again"],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        slots: [shownSlot({ mounted: false }), shownSlot({ input: 2, mounted: false })],
        actions: [
          { kind: "time", ms: 2500 },
          { kind: "set", input: 2 },
          { kind: "time", ms: 1000 },
          { kind: "toggle", slot: 1, write: "none" },
          { kind: "set", input: 2 },
          { kind: "time", ms: 6000 },
          { kind: "invalidate", scope: 2 },
          answer(2),
          { kind: "toggle", slot: 0, write: "none" },
          answer(1, "failure"),
          { kind: "time", ms: 1000 },
          { kind: "retry", slot: 0 },
          { kind: "time", ms: 2500 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "components that read one property, or one part through select",
    enters: ["a refetch fails with data"],
    build: (): History => {
      return {
        ...base,
        slots: [shownSlot({ reads: ["data"] }), shownSlot({ input: 1, reads: ["error"] })],
        actions: [
          { kind: "set", input: 1 },
          { kind: "invalidate", scope: 1 },
          answer(1, "failure"),
          { kind: "invalidate", scope: 1 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "a component that reads only confirmed",
    enters: ["a refetch fails with data"],
    build: (): History => {
      return {
        ...base,
        slots: [
          shownSlot({ reads: ["confirmed"], select: "object" }),
          shownSlot({ input: 2, reads: ["isFetching"] }),
        ],
        actions: [
          { kind: "set", input: 1 },
          { kind: "invalidate", scope: "all" },
          answer(1, "failure"),
          answer(2),
          { kind: "server edits", input: 1, retitle: true },
          { kind: "invalidate", scope: 1 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "data arrives during an Action, then another fetch starts",
    enters: ["an Action holds a change", "a fetch starts during an Action"],
    build: (): History => {
      return {
        ...base,
        slots: [shownSlot(), shownSlot({ reads: ["isFetching"] })],
        actions: [
          { kind: "action starts" },
          { kind: "server edits", input: 1, retitle: true },
          { kind: "invalidate", scope: 1 },
          answer(1),
          { kind: "invalidate", scope: 1 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a component switches entries, then data arrives during an Action and another fetch starts",
    enters: ["a component switches entries", "an Action holds a change"],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "switch", slot: 0 },
          { kind: "action starts" },
          { kind: "server edits", input: 2, retitle: true },
          { kind: "invalidate", scope: 2 },
          answer(2),
          { kind: "invalidate", scope: 2 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a component starts reading a failed refetch's error, then data arrives during an Action and another fetch starts",
    enters: ["a component starts reading", "a refetch fails with data", "an Action holds a change"],
    build: (): History => {
      return {
        ...base,
        slots: [shownSlot({ reads: ["data"] }), shownSlot({ input: 2, mounted: false })],
        actions: [
          { kind: "invalidate", scope: 1 },
          answer(1, "failure"),
          { kind: "read", slot: 0, property: "error" },
          { kind: "read", slot: 0, property: "isFetching" },
          { kind: "action starts" },
          { kind: "server edits", input: 1, retitle: true },
          { kind: "invalidate", scope: 1 },
          answer(1),
          { kind: "invalidate", scope: 1 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "two components mount at once during an Action, and the second gets the fetch the first starts",
    enters: [
      "two components mount at once",
      "two components mount at once during an Action",
      "a fetch starts between a render and its mount during an Action",
      "a component mounts during an Action",
      "stale on mount",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [shownSlot({ mounted: false }), shownSlot({ mounted: false })],
        actions: [
          { kind: "time", ms: 2500 },
          { kind: "toggle both" },
          answer(1),
          { kind: "toggle both" },
          { kind: "time", ms: 2500 },
          { kind: "action starts" },
          { kind: "toggle both" },
          { kind: "server edits", input: 1, retitle: true },
          answer(1),
          { kind: "invalidate", scope: 1 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "useQueries keeps one entry's held change while a fetch of the other starts",
    enters: ["an Action holds a change", "a fetch starts during an Action"],
    build: (): History => {
      return {
        ...base,
        slots: [shownSlot({ mounted: false }), shownSlot({ kind: "queries" })],
        actions: [
          { kind: "action starts" },
          { kind: "set", input: 2 },
          { kind: "invalidate", scope: 1 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a fetch ends between a render and its mount during an Action",
    enters: [
      "a fetch ends between a render and its mount during an Action",
      "the cache changes between a render and its mount",
      "a component mounts during an Action",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [shownSlot(), shownSlot({ mounted: false })],
        actions: [
          { kind: "action starts" },
          { kind: "invalidate", scope: 1 },
          { kind: "toggle", slot: 1, write: "set" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a fetch ends between the render and the mount of a component that reads only isFetching",
    enters: [
      "a fetch ends between a render and its mount",
      "the cache changes between a render and its mount",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [shownSlot(), shownSlot({ reads: ["isFetching"], mounted: false })],
        actions: [
          { kind: "invalidate", scope: 1 },
          { kind: "toggle", slot: 1, write: "set" },
        ],
      };
    },
  },
  {
    name: "select throws for new data, also for a component that reads only isFetching",
    enters: ["select throws for new data", "select throws in a render"],
    build: (): History => {
      return {
        ...base,
        slots: [
          shownSlot({ select: "strict", reads: ["data"] }),
          shownSlot({ select: "strict", reads: ["isFetching"], mounted: false }),
        ],
        actions: [
          { kind: "toggle", slot: 1, write: "none" },
          { kind: "server edits", input: 1, retitle: true },
          { kind: "invalidate", scope: 1 },
          answer(1),
          { kind: "set", input: 1 },
          { kind: "retry", slot: 0 },
          { kind: "action starts" },
          { kind: "invalidate", scope: 1 },
          answer(1),
          { kind: "action ends" },
          { kind: "retry", slot: 1 },
        ],
      };
    },
  },
  {
    name: "select gives the same part, then a new one",
    enters: ["stale on mount"],
    build: (): History => {
      return {
        ...base,
        slots: [
          shownSlot({ reads: ["data"], select: "object" }),
          shownSlot({ input: 1, reads: ["data", "confirmed"], select: "title", mounted: false }),
        ],
        actions: [
          { kind: "server edits", input: 1, retitle: false },
          { kind: "invalidate", scope: 1 },
          answer(1),
          { kind: "time", ms: 1000 },
          { kind: "toggle", slot: 1, write: "none" },
          answer(1),
          { kind: "server edits", input: 1, retitle: true },
          { kind: "invalidate", scope: 1 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "a property read after commit is not tracked",
    enters: ["a property read after commit changes"],
    build: (): History => {
      return {
        ...base,
        slots: [shownSlot({ reads: ["data"] }), shownSlot({ input: 2, mounted: false })],
        actions: [
          { kind: "peek", slot: 0, property: "isFetching" },
          { kind: "invalidate", scope: 1 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "a component changes select, including after a hidden data change",
    enters: ["a component changes select"],
    build: (): History => {
      return {
        ...base,
        slots: [
          shownSlot({ reads: ["data"], select: "object" }),
          shownSlot({ input: 2, mounted: false }),
        ],
        actions: [
          { kind: "select", slot: 0, select: "title" },
          { kind: "select", slot: 0, select: "object" },
          { kind: "set", input: 1 },
          { kind: "select", slot: 0, select: "title" },
          { kind: "select", slot: 0, select: "none" },
        ],
      };
    },
  },
  {
    name: "select is reused while data and select do not change",
    enters: ["select is reused for unchanged data", "a refetch fails with data"],
    build: (): History => {
      return {
        ...base,
        slots: [
          shownSlot({ reads: ["data", "isFetching"], select: "title" }),
          shownSlot({ input: 2, mounted: false }),
        ],
        actions: [
          { kind: "invalidate", scope: 1 },
          answer(1, "failure"),
          { kind: "invalidate", scope: 1 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "a component returns to an entry with fewer reads",
    enters: ["a component returns to an entry with fewer reads"],
    build: (): History => {
      return {
        ...base,
        slots: [shownSlot({ reads: ["data"] }), shownSlot({ input: 2, mounted: false })],
        actions: [
          { kind: "read", slot: 0, property: "isFetching" },
          { kind: "switch", slot: 0, resetReads: true },
          { kind: "switch", slot: 0 },
          { kind: "invalidate", scope: 1 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "an entry is removed between a render and its mount, then revived",
    enters: ["an entry is removed between a render and its mount"],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "toggle", slot: 1, write: "remove then set" },
          { kind: "invalidate", scope: 2 },
          answer(2),
        ],
      };
    },
  },
  {
    name: "set and invalidate coalesce in one turn during an Action",
    enters: [
      "set and invalidate coalesce in one turn during an Action",
      "invalidate and set coalesce in one turn during an Action",
    ],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "action starts" },
          { kind: "burst", pattern: "set then invalidate", input: 1 },
          { kind: "burst", pattern: "invalidate then set", input: 1 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "reconnect refetches a cleared entry before set restores it",
    enters: ["reconnect refetches a cleared entry before set restores it"],
    build: (): History => {
      return {
        ...base,
        actions: [{ kind: "burst", pattern: "clear, online, then set", input: 1 }],
      };
    },
  },
  {
    name: "reconnect refetches a failed entry after a second even with long staleTime",
    enters: ["reconnect refetches a failed entry after a second"],
    build: (): History => {
      return {
        ...base,
        clientStaleTime: 2000,
        actions: [{ kind: "burst", pattern: "clear, fail, wait, online, then set", input: 1 }],
      };
    },
  },
  {
    name: "client.query reads a removed observed entry without fetching",
    enters: ["client.query reads a removed observed entry without fetching"],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "time", ms: 1000 },
          { kind: "remove", input: 1 },
          { kind: "client query", input: 1, mode: "plain" },
        ],
      };
    },
  },
  {
    name: "client.query aborts when cleared and set, or removed after a failure, while observed",
    enters: [
      "client.query aborts when cleared and set while observed",
      "client.query aborts when removed after a failure while observed",
    ],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "time", ms: 1000 },
          { kind: "client query", input: 1, mode: "clear then set" },
          { kind: "time", ms: 1000 },
          { kind: "client query", input: 1, mode: "clear, fail, then remove" },
        ],
      };
    },
  },
] as const;

function historiesFor() {
  return { arbitrary: histories, states: STATES, runs: 40, fixedSeeds: [20_261_211], constructed };
}

function corruptStep(
  trace: readonly Observation[],
  index: number,
  change: (value: ObservedStep) => ObservedStep
): readonly Observation[] {
  let seen = -1;

  return trace.map((observation) => {
    if (observation.checkpoint !== "step") {
      return observation;
    }

    seen += 1;

    return seen === index && isObservedStep(observation.value)
      ? { ...observation, value: change(observation.value) }
      : observation;
  });
}

// ---------------------------------------------------------------------------------------------
// The properties

const reached = (_: History, __: readonly Observation[], expected: Expected) => {
  return expected.reach;
};

oracleProperty({
  id: "delivery/shown",
  law: {
    statement:
      "For every history, once no Action runs, each component shows, for each entry, its data through select, confirmed as the data before select, error as the failure of the latest fetch since the data was written, and isFetching as whether a fetch runs; the fallback while an entry has no data; and its Error Boundary with the original error when an entry has no data and failed less than a second ago and was not invalidated since, or when select throws for its data; a component that mounts while each of its entries has data commits that data without showing its fallback first; a result has data, confirmed, error, and isFetching, and nothing else.",
    authority:
      'SPEC.md, "データを読む": "useQuery は Suspense 前提で、データがない間は suspend する。描画された時点で data は必ずある"; "クエリのエラー": "useQuery はデータがないときだけエラーを Error Boundary に投げる", "データがある状態で再取得に失敗した場合は、古いデータを返し続ける", "失敗から1秒の間、表示しようとすると、再取得せずにエラーを throw する"; "キャッシュの変更の届け方": "useQuery はキャッシュの最新の値から表示を始める"; "アプリが渡した関数の例外": "select が throw したときは、描画中のほかの例外と同じく Error Boundary に届く", "再描画するかを決めるときにも、新しいデータで select を呼ぶ。そこで throw したら再描画し、描画の中で select を呼び直して throw させる"; "無限スクロールのクエリ": "普通のエントリには fetchNextPage と hasNextPage がない".',
    limits: "Two components, one definition with two entries; no optimistic updates.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: checkShown,
  calibrations: [
    {
      name: "a component with data shows its fallback as it mounts",
      law: SHOWN,
      history: { constructed: "a component mounts during an Action" },
      corrupt: (trace) => {
        return corruptStep(trace, 3, (value) => {
          return {
            ...value,
            events: [{ slot: 1, kind: "loading", instance: 0, codes: [] }, ...value.events],
          };
        });
      },
    },
    {
      name: "a refetch's result is not shown",
      law: SHOWN,
      history: { constructed: "focus and reconnect after the data goes stale" },
      corrupt: (trace) => {
        return corruptStep(trace, 6, (value) => {
          return {
            ...value,
            views: [{ status: "shown", results: [{ data: { id: 1, title: "a", rev: 0 } }] }],
          };
        });
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#useRendered",
    "src/react/use-base-query.ts#fetchOptimistic",
    "src/react/use-base-query.ts#hasData",
    "src/react/use-base-query.ts#slotOf",
    "src/react/use-base-query.ts#selectedFrom",
    "src/react/use-base-query.ts#selectedIn",
    "src/react/use-base-query.ts#createResult",
    "src/react/use-base-query.ts#resultIn",
    "src/react/use-base-query.ts#shouldNotifyListeners",
    "src/react/use-base-query.ts#withFetchOf",
    "src/react/use-base-query.ts#changeOf",
    "src/react/use-base-query.ts#setUrgent",
    "src/react/use-base-query.ts#setMoved",
    "src/react/use-base-query.ts#publishTracked",
    "src/react/use-base-query.ts#pruneSlots",
    "src/react/use-base-query.ts#trackResult",
    "src/react/use-base-query.ts#keyOf",
    "src/react/use-query.ts#useQuery",
    "src/react/use-queries.ts#useQueries",
    "src/react/query-provider.tsx#QueryProvider",
    "src/core/query-client.ts#createQueryClient",
    "src/core/query.ts#isStaleByTime",
    "src/core/query.ts#getSnapshot",
    "src/core/query.ts#isRemoved",
    "src/core/focus.ts#mount",
    "src/core/notify.ts#createNotifier",
  ],
});

oracleProperty({
  id: "delivery/held",
  law: {
    statement:
      "For every history, while an Action runs, a component shown since before the Action, or since it first committed during it, keeps showing the data, confirmed, and error it showed then; its isFetching reflects urgent fetch updates immediately, including when a fetch starts or coalesces with set in the same turn, starts between its render and its mount, or started before it began reading isFetching; and clear() shows its fallback at once.",
    authority:
      'SPEC.md, "キャッシュの変更の届け方": "実行中の Action があると、キャッシュの変更は、実行中の Action がすべて終わるまで画面に出ない", "次の2つは transition の外で届ける。取得が始まったこと…client.clear() でデータを消したこと", "2つ目は描画の後に始まったこの取得をマウントしたときに受け取り、Action の終わりを待たずに isFetching が true になる", "Action の実行中に transition の外でマウントした useQuery は、同じエントリを前から表示しているコンポーネントと表示が違うことがある"; "再描画を減らす仕組み": "取得の開始と clear() は transition の外で届けるので、画面が描かれる前に新しい値になる".',
    limits:
      "One Action at a time; a component that shows again after clear() during an Action is checked only for its status until the Action ends.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: compareViews(HELD, true),
  calibrations: [
    {
      name: "a refetch's result shows during the Action",
      law: HELD,
      history: { constructed: "a refetch during an Action" },
      corrupt: (trace) => {
        return corruptStep(trace, 4, (value) => {
          return {
            ...value,
            views: [
              {
                status: "shown",
                results: [
                  {
                    data: { id: 1, title: "a+", rev: 2 },
                    error: null,
                    isFetching: false,
                    confirmed: { id: 1, title: "a+", rev: 2 },
                  },
                ],
              },
              { status: "unmounted" },
            ],
          };
        });
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#useRendered",
    "src/react/use-base-query.ts#fetchOptimistic",
    "src/react/use-base-query.ts#hasData",
    "src/react/use-base-query.ts#slotOf",
    "src/react/use-base-query.ts#selectedFrom",
    "src/react/use-base-query.ts#selectedIn",
    "src/react/use-base-query.ts#createResult",
    "src/react/use-base-query.ts#resultIn",
    "src/react/use-base-query.ts#shouldNotifyListeners",
    "src/react/use-base-query.ts#withFetchOf",
    "src/react/use-base-query.ts#changeOf",
    "src/react/use-base-query.ts#setUrgent",
    "src/react/use-base-query.ts#setMoved",
    "src/react/use-base-query.ts#publishTracked",
    "src/react/use-base-query.ts#pruneSlots",
    "src/react/use-base-query.ts#trackResult",
    "src/react/use-base-query.ts#keyOf",
    "src/react/use-query.ts#useQuery",
    "src/react/use-queries.ts#useQueries",
    "src/react/query-provider.tsx#QueryProvider",
    "src/core/query-client.ts#createQueryClient",
    "src/core/query.ts#isStaleByTime",
    "src/core/query.ts#getSnapshot",
    "src/core/query.ts#isRemoved",
    "src/core/focus.ts#mount",
    "src/core/notify.ts#createNotifier",
  ],
});

oracleProperty({
  id: "delivery/fetches",
  law: {
    statement:
      "For every history, fn is asked for an entry exactly when a component renders it without data while no fetch runs and its failure, if any, is a second old or was invalidated; when a component first commits and the entry is invalidated or older than its staleTime, at least a second; when invalidate finds it shown or fetching; when focus or reconnect finds it shown, stale or without fresh data (including cleared or failed for a second), and not fetching; when client.query reads a non-removed entry that is empty, stale, or invalidated; and never for a removed entry, with client.query aborting when its fetch is cancelled by set or remove.",
    authority:
      'SPEC.md, "Suspense 前提": "コンポーネントはエントリの結果を、結果の時刻から1秒の間そのまま使う"; "取得": "invalidate は範囲の中のエントリを stale にする。表示中か取得中のエントリはすぐに再取得する", "1つのエントリの取得は同時に1つだけにする"; "キャッシュを消す操作": "消えるまでは再取得しない。invalidate、フォーカス、再接続のどれでも同じ".',
    limits: "Fetches are counted per entry; their order across entries is not.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: checkFetches,
  calibrations: [
    {
      name: "focus refetches data a second old a second time",
      law: FETCHES,
      history: { constructed: "focus and reconnect after the data goes stale" },
      corrupt: (trace) => {
        return corruptStep(trace, 3, (value) => {
          return { ...value, asked: [2, 0] };
        });
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#useRendered",
    "src/react/use-base-query.ts#fetchOptimistic",
    "src/react/use-base-query.ts#hasData",
    "src/react/use-base-query.ts#slotOf",
    "src/react/use-base-query.ts#selectedFrom",
    "src/react/use-base-query.ts#selectedIn",
    "src/react/use-base-query.ts#createResult",
    "src/react/use-base-query.ts#resultIn",
    "src/react/use-base-query.ts#shouldNotifyListeners",
    "src/react/use-base-query.ts#withFetchOf",
    "src/react/use-base-query.ts#changeOf",
    "src/react/use-base-query.ts#setUrgent",
    "src/react/use-base-query.ts#setMoved",
    "src/react/use-base-query.ts#publishTracked",
    "src/react/use-base-query.ts#pruneSlots",
    "src/react/use-base-query.ts#trackResult",
    "src/react/use-base-query.ts#keyOf",
    "src/react/use-query.ts#useQuery",
    "src/react/use-queries.ts#useQueries",
    "src/react/query-provider.tsx#QueryProvider",
    "src/core/query-client.ts#createQueryClient",
    "src/core/query.ts#isStaleByTime",
    "src/core/query.ts#getSnapshot",
    "src/core/query.ts#isRemoved",
    "src/core/focus.ts#mount",
    "src/core/notify.ts#createNotifier",
  ],
});

oracleProperty({
  id: "delivery/renders",
  law: {
    statement:
      "For every history, a component commits a new render only when a property it read during render, or what select returned, changed by Object.is since its last commit, when it shows again after its fallback, or when its props change; a component that switched entries, woke from a cleared entry, had its entry removed and restored on mount, or had a change held back by an Action may render again while its state catches up; and select is reused while its data and function do not change.",
    authority:
      'SPEC.md, "再描画を減らす仕組み": "描画中に読まれたプロパティが変わったときだけ再描画する", "select…結果が変わったときだけ再描画する", "select の結果は、データと select の関数がどちらも前と同じときだけ使い回す", "結果にも構造共有をかける".',
    limits: "Renders are seen through commits; select reuse is checked outside an Action.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: checkRenders,
  calibrations: [
    {
      name: "a render repeats what the last one read",
      law: RENDERS,
      history: { constructed: "a refetch during an Action" },
      corrupt: (trace) => {
        return corruptStep(trace, 0, (value) => {
          const first = value.events.find((event) => {
            return event.kind === "render";
          });

          return first === undefined ? value : { ...value, events: [...value.events, first] };
        });
      },
    },
    {
      name: "select runs again while data and select are unchanged",
      law: RENDERS,
      history: { constructed: "select is reused while data and select do not change" },
      corrupt: (trace) => {
        return corruptStep(trace, 1, (value) => {
          return { ...value, selectCalls: [5, 0] };
        });
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#useRendered",
    "src/react/use-base-query.ts#fetchOptimistic",
    "src/react/use-base-query.ts#hasData",
    "src/react/use-base-query.ts#slotOf",
    "src/react/use-base-query.ts#selectedFrom",
    "src/react/use-base-query.ts#selectedIn",
    "src/react/use-base-query.ts#createResult",
    "src/react/use-base-query.ts#resultIn",
    "src/react/use-base-query.ts#shouldNotifyListeners",
    "src/react/use-base-query.ts#withFetchOf",
    "src/react/use-base-query.ts#changeOf",
    "src/react/use-base-query.ts#setUrgent",
    "src/react/use-base-query.ts#setMoved",
    "src/react/use-base-query.ts#publishTracked",
    "src/react/use-base-query.ts#pruneSlots",
    "src/react/use-base-query.ts#trackResult",
    "src/react/use-base-query.ts#keyOf",
    "src/react/use-query.ts#useQuery",
    "src/react/use-queries.ts#useQueries",
    "src/react/query-provider.tsx#QueryProvider",
    "src/core/query-client.ts#createQueryClient",
    "src/core/query.ts#isStaleByTime",
    "src/core/query.ts#getSnapshot",
    "src/core/query.ts#isRemoved",
    "src/core/focus.ts#mount",
    "src/core/notify.ts#createNotifier",
  ],
});

oracleProperty({
  id: "delivery/shared",
  law: {
    statement:
      "For every history, a component that shows, for a property it reads, a value equal to the one it showed before, with no fallback, change of entry, or remount between, shows the same object: a fetch or a set that leaves the data equal keeps its object, and so does select's result.",
    authority:
      'SPEC.md, "再描画を減らす仕組み": "構造共有は常に有効にする (TanStack と同じ)。再取得の結果のうち中身が変わっていない部分は、前のオブジェクトを使い回す", "set で書いた値にもかける" and "結果にも構造共有をかける".',
    limits:
      "Values are compared as the driver records them: structured clones of the data, the label of an error. Only whole values: the parts of a value that changed are not checked.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: checkShared,
  calibrations: [
    {
      name: "a refetch that returns equal data gives a new object",
      law: SHARED,
      history: { constructed: "a component mounts during an Action" },
      corrupt: (trace) => {
        return corruptStep(trace, 5, (value) => {
          return {
            ...value,
            events: value.events.map((event) => {
              return {
                ...event,
                codes: event.codes.map((code) => {
                  return code === "#2" ? "#99" : code;
                }),
              };
            }),
          };
        });
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#useRendered",
    "src/react/use-base-query.ts#fetchOptimistic",
    "src/react/use-base-query.ts#hasData",
    "src/react/use-base-query.ts#slotOf",
    "src/react/use-base-query.ts#selectedFrom",
    "src/react/use-base-query.ts#selectedIn",
    "src/react/use-base-query.ts#createResult",
    "src/react/use-base-query.ts#resultIn",
    "src/react/use-base-query.ts#shouldNotifyListeners",
    "src/react/use-base-query.ts#withFetchOf",
    "src/react/use-base-query.ts#changeOf",
    "src/react/use-base-query.ts#setUrgent",
    "src/react/use-base-query.ts#setMoved",
    "src/react/use-base-query.ts#publishTracked",
    "src/react/use-base-query.ts#pruneSlots",
    "src/react/use-base-query.ts#trackResult",
    "src/react/use-base-query.ts#keyOf",
    "src/react/use-query.ts#useQuery",
    "src/react/use-queries.ts#useQueries",
    "src/react/query-provider.tsx#QueryProvider",
    "src/core/query-client.ts#createQueryClient",
    "src/core/query.ts#isStaleByTime",
    "src/core/query.ts#getSnapshot",
    "src/core/query.ts#isRemoved",
    "src/core/focus.ts#mount",
    "src/core/notify.ts#createNotifier",
  ],
});
