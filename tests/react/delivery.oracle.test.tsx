// @vitest-environment happy-dom

/*
This oracle owns how the cache reaches components: what `useQuery` and `useQueries` show after
each change to the cache, what `useIsFetching` reports across scopes and transitions, what
`queries.onError` receives, the fallback and the Error Boundary, when a component's render, mount,
focus, or reconnect asks `fn` for an entry, what an Action holds back, and when a component
renders again. It owns `src/react/use-base-query.ts#useBaseQuery`,
`src/react/use-query.ts#useQuery`, `src/react/use-queries.ts#useQueries`,
`src/react/use-is-fetching.ts#useIsFetching`, `src/react/query-provider.tsx#QueryProvider`,
the client's side of observers (`src/core/query-client.ts#createQueryClient`), staleness
(`src/core/query.ts#isStaleByTime`, `src/core/query.ts#getSnapshot`, `src/core/query.ts#isRemoved`),
focus and reconnect (`src/core/focus.ts#mount`), and the notifier (`src/core/notify.ts#createNotifier`).

```tsx
const { data, confirmed } = useQuery(itemQueries.item(1));
const isFetching = useIsFetching(itemQueries.item(1));
// no data -> the fallback, and one fetch; a failure a second old or less -> the Error Boundary
// a refetch fails -> the old data stays, queries.onError receives the failure, no re-render
// client.clear() -> the fallback at once, and useIsFetching turns false at once
startTransition(async () => { await upload(); }); // -> data stays as it was until it ends,
// while useIsFetching turns true at once when a fetch starts and holds true until the Action ends
```

When does a component show a change to the cache, and when does it ask `fn` again? Data changes
flow to `useQuery` and `useQueries` inside `startTransition`, except `clear()` which suspends at
once; fetching state changes flow separately to `useIsFetching`, where `false -> true` and `clear()`
deliver outside `startTransition` while normal `true -> false` delivers inside `startTransition`.
A `useQuery` or `useQueries` component fetches what it renders without data, what is stale when it
mounts, and what invalidate, focus, or reconnect finds stale while it is shown. `useIsFetching` is
passive: it never suspends, never starts a fetch, never blocks GC, and always returns `false` on
the server.

The laws:

- Shown. For every history, once no Action runs, each `useQuery` and `useQueries` component shows `{
  data, confirmed }` as a plain object with no getters and no extra properties, shows the fallback
  while an entry has no data, shows its Error Boundary with the original error when an entry has no
  data while no fetch runs and failed less than a second ago without being invalidated since, and
  never shows a fallback when mounting with data; each `useIsFetching` component shows whether any
  entry in its scope is fetching; and `queries.onError` receives every fetch failure with `hasData`.
- Held. For every history, while an Action runs, a `useQuery` or `useQueries` component keeps
  showing the `{ data, confirmed }` it showed when the Action started (or first committed during it)
  and suspends at once on `clear()`; a `useIsFetching` component reflects `false -> true` (including
  a fetch started between render and mount) and `clear()` at once, while holding normal `true ->
  false` until the Action ends.
- Fetches. For every history, `fn` is asked for an entry exactly when a `useQuery`/`useQueries`
  component renders it without data while no fetch runs and its failure, if any, is a second old or
  was invalidated; when a `useQuery`/`useQueries` component first commits and the entry is
  invalidated or older than its `staleTime` (at least a second); when invalidate finds it observed
  by a query component or fetching; when focus or reconnect finds it observed by a query component,
  stale, and not fetching; when `client.query` reads a non-removed entry that is empty, stale, or
  invalidated; and never because of `useIsFetching` or for a removed entry.
- Renders. For every history, a `useQuery`/`useQueries` component commits a new render only when
  `data` or `confirmed` changes by `Object.is`, when it shows again after its fallback, when its
  props change, or on a catch-up (entry switch, `clear()` of the entry it showed before switching
  while it waits in its fallback, recovery from `clear()` or render-to-mount removal, or Action end
  after a held change); it never renders on fetch start, equal-data refetch, failed refetch with
  data, or `remove`. A `useIsFetching` component commits a new render only when its boolean changes,
  its props change, or on Action end after a held change.
- Shared. For every history, a `useQuery`/`useQueries` component that shows a value equal to the one
  it showed before, with no fallback, change of entry, or remount between, shows the same object
  (`Object.is`).
- Fetching scopes. Across two namespaces and multiple definitions, `useIsFetching` isolates entry,
  definition, namespace, and omitted scopes, updates on scope switches and no longer reads the
  scope it showed before, also after it unmounts, delivers `false -> true` and `clear()` urgently
  during an Action while holding normal `true -> false`, stays passive, and always returns `false`
  on the server.

How the oracle knows: the model replays each history on a model cache of two entries and four
components, two `useQuery` or `useQueries` slots and two `useIsFetching` slots, from the
laws and their limits. After each action it predicts what every component shows, how many times `fn`
was asked for each entry, what `queries.onError` received, and which components may render once
with unchanged values. The histories order the client's methods, server edits, time, focus,
reconnect, mounts, writes between a component's render and its subscription, entry and scope
switches, renders of the parent, and an Action held open by a deferred promise. The driver renders
the real hooks under fake timers, settles each `fn` call when the history answers it, and after
each action records every component's last commit, the objects it committed, its fallback and
Error Boundary, and the fetch counts; each law compares that record with the model's prediction for
the same step. The fetching scopes law has its own model of the fetching entries across two
namespaces, and its own driver, which fetches with `client.query`, renders `useIsFetching` once on
the server, and mounts the components with `createRoot` or `hydrateRoot`, with fetches that run
before the first render and one write or fetch start between that render and the passive effects.

Limits: no optimistic updates or mutations (they belong to the optimistic oracle); only a `useQuery`
component switches its entry (outside a transition); one Action at a time, started with
`useTransition`'s `startTransition`; no render throws to an Error Boundary while an Action runs;
while an Action runs, a component shown again after a `clear()` that left its entries empty at the
end of its turn is checked, until the next `clear()`, only to show data they held since that
`clear()`, and the latest data when its parent renders, and one that switches entries only to show
data until the Action ends (it reads the latest cache at each render, and React decides when it
renders); when an Action ends after the cache held a different value for a component's entry, the
component may show a value equal to the one it showed as a new object (structural sharing compares a
refetch with the cache's previous value, not with what the component shows); renders are observed
through commits, so a render React discards without committing is not observed.
*/

import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
  act,
  Fragment,
  memo,
  startTransition,
  Suspense,
  useEffect,
  useId,
  useLayoutEffect,
  useTransition,
} from "react";
import type { ReactNode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { ErrorBoundary } from "react-error-boundary";
import { vi } from "vite-plus/test";

import {
  defineQueries,
  QueryProvider,
  useIsFetching,
  useQueries,
  useQuery,
} from "../../src/index.ts";
import type { QueryClient, QueryEntry, QueryResult, QueryScope } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";
import { isolateReact } from "../support/isolate-react.ts";

type Input = 1 | 2;

type Absent = "absent";

type FetchingScope = Input | "definition" | "namespace" | "all";

interface QuerySlotConfig {
  readonly kind: "query" | "queries";
  readonly input: Input;
  readonly staleTime: number | Absent;
  readonly mounted: boolean;
}

interface FetchingSlotConfig {
  readonly scope: FetchingScope;
  readonly mounted: boolean;
}

type BurstPattern =
  | "set then invalidate"
  | "invalidate then set"
  | "clear, online, then set"
  | "clear, fail, wait, online, then set";

type ClientQueryMode =
  | "plain"
  | "clear then set"
  | "clear, fail, then remove"
  | "clear and remove while it waits"
  | "clear and set while it waits";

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
  | {
      readonly kind: "toggle";
      readonly slot: 0 | 1;
      readonly writeBeforeSubscribe: "none" | "set" | "invalidate" | "remove then set" | "clear";
    }
  | { readonly kind: "toggle both" }
  | {
      readonly kind: "toggle fetching";
      readonly slot: 0 | 1;
      readonly writeBeforeSubscribe: "none" | "set" | "invalidate" | "clear";
    }
  | { readonly kind: "toggle query and fetching" }
  | {
      readonly kind: "mount in a transition";
      readonly slot: 0 | 1;
      readonly answers: "at once" | "later";
    }
  | { readonly kind: "retry"; readonly slot: 0 | 1 }
  // A useQuery component switches to the other entry, outside a transition.
  | { readonly kind: "switch"; readonly slot: 0 | 1 }
  | { readonly kind: "switch fetching"; readonly slot: 0 | 1; readonly scope: FetchingScope }
  | { readonly kind: "parent renders" }
  // The parent renders with another staleTime for one component.
  | { readonly kind: "change staleTime"; readonly slot: 0 | 1; readonly staleTime: number | Absent }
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
  readonly clientStaleTime: number | Absent;
  readonly definitionStaleTime: number | Absent;
  readonly gcTime: number | Absent;
  readonly refetchOnWindowFocus: boolean | Absent;
  readonly refetchOnReconnect: boolean | Absent;
  readonly seeds: readonly Input[];
  readonly slots: readonly [QuerySlotConfig, QuerySlotConfig];
  readonly fetchingSlots: readonly [FetchingSlotConfig, FetchingSlotConfig];
  readonly actions: readonly Action[];
}

// The histories reach each law's edges by ordering these actions. Cache actions call the client's
// methods or change what the client sees: the server's data, the clock, focus, and the network.
// Component actions mount and unmount slots, switch entries and scopes, reset an Error Boundary, and
// start or end the Action. A toggle's `writeBeforeSubscribe` writes from a sibling's layout effect,
// after the component rendered and before its effect subscribed, the window in which the hooks must
// catch up on mount. When a toggle unmounts useIsFetching, the write runs in the same commit, before
// the effect's cleanup unsubscribes. A mount in a transition renders an unmounted slot while no
// Action runs; with `answers: "at once"`, fn resolves every call of the step at once, so React
// renders the suspended mount again before it commits a fallback. Time steps of 500 to 6000 ms
// fall on both sides of the 1-second rule, a staleTime of 2000 ms, and a gcTime of 3000 ms.
const inputArb: fc.Arbitrary<Input> = fc.constantFrom(1, 2);
const staleTimeArb = fc.constantFrom<number | Absent>("absent", 0, 2000, Infinity);

const fetchingScopeArb: fc.Arbitrary<FetchingScope> = fc.constantFrom<FetchingScope>(
  1,
  2,
  "definition",
  "namespace",
  "all"
);

const querySlotArb: fc.Arbitrary<QuerySlotConfig> = fc.record({
  kind: fc.constant("query" as const),
  input: inputArb,
  staleTime: staleTimeArb,
  mounted: fc.boolean(),
});

const queriesSlotArb: fc.Arbitrary<QuerySlotConfig> = fc.record({
  kind: fc.constant("queries" as const),
  input: fc.constant<Input>(1),
  staleTime: staleTimeArb,
  mounted: fc.boolean(),
});

const slotConfigArb: fc.Arbitrary<QuerySlotConfig> = fc.oneof(
  { weight: 3, arbitrary: querySlotArb },
  { weight: 1, arbitrary: queriesSlotArb }
);

const fetchingSlotArb: fc.Arbitrary<FetchingSlotConfig> = fc.record({
  scope: fetchingScopeArb,
  mounted: fc.boolean(),
});

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("answer" as const),
      input: inputArb,
      result: fc.constantFrom(
        "data" as const,
        "data" as const,
        "failure" as const,
        "undefined" as const
      ),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("server edits" as const),
      input: inputArb,
      retitle: fc.boolean(),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("invalidate" as const),
      scope: fc.constantFrom<Input | "all">(1, 2, "all"),
    }),
  },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("set" as const), input: inputArb }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("remove" as const), input: inputArb }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("clear" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("visibility" as const),
      state: fc.constantFrom("visible" as const, "hidden" as const),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("online" as const) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("time" as const),
      ms: fc.constantFrom(500, 1000, 2500, 6000),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("burst" as const),
      input: inputArb,
      pattern: fc.constantFrom<BurstPattern>(
        "set then invalidate",
        "invalidate then set",
        "clear, online, then set",
        "clear, fail, wait, online, then set"
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("client query" as const),
      input: inputArb,
      mode: fc.constantFrom<ClientQueryMode>(
        "plain",
        "clear then set",
        "clear, fail, then remove",
        "clear and remove while it waits",
        "clear and set while it waits"
      ),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("toggle" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
      writeBeforeSubscribe: fc.constantFrom(
        "none" as const,
        "none" as const,
        "set" as const,
        "invalidate" as const,
        "remove then set" as const,
        "clear" as const
      ),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("toggle both" as const) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("toggle fetching" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
      writeBeforeSubscribe: fc.constantFrom(
        "none" as const,
        "none" as const,
        "set" as const,
        "invalidate" as const,
        "clear" as const
      ),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("toggle query and fetching" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("mount in a transition" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
      answers: fc.constantFrom("at once" as const, "later" as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("retry" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("switch" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("switch fetching" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
      scope: fetchingScopeArb,
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("parent renders" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("change staleTime" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
      staleTime: staleTimeArb,
    }),
  },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("action starts" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("action ends" as const) }) }
);

const randomHistories: fc.Arbitrary<History> = fc.record({
  clientStaleTime: staleTimeArb,
  definitionStaleTime: staleTimeArb,
  gcTime: fc.constantFrom<number | Absent>("absent", 0, 3000, Infinity),
  refetchOnWindowFocus: fc.constantFrom<boolean | Absent>("absent", true, false),
  refetchOnReconnect: fc.constantFrom<boolean | Absent>("absent", true, false),
  seeds: fc.subarray<Input>([1, 2]),
  slots: fc.tuple(slotConfigArb, slotConfigArb),
  fetchingSlots: fc.tuple(fetchingSlotArb, fetchingSlotArb),
  actions: fc.array(actionArb, { minLength: 1, maxLength: 14 }),
});

const T0 = 1_000_000;
const MIN_TIME = 1000;
const DEFAULT_GC = 5 * 60 * 1000;

interface Content {
  readonly id: Input;
  readonly title: string;
  readonly rev: number;
}

interface ResultView {
  readonly data: Content;
  readonly confirmed: Content;
}

type View =
  | { readonly status: "unmounted" }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: string }
  | { readonly status: "shown"; readonly results: readonly ResultView[] | undefined }
  | { readonly status: "shown"; readonly sinceClear: readonly (readonly Content[])[] };

type FetchingView =
  | { readonly status: "unmounted" }
  | { readonly status: "shown"; readonly fetching: boolean };

interface ErrorReport {
  readonly label: string;
  readonly hasData: boolean;
}

type QueryOutcome =
  | { readonly kind: "pending" }
  | { readonly kind: "aborted" }
  | { readonly kind: "data"; readonly data: Content }
  | { readonly kind: "error"; readonly message: string };

type CatchUpSlot = "query:0" | "query:1" | "fetching:0" | "fetching:1";

const CATCH_UP_SLOTS: readonly CatchUpSlot[] = ["query:0", "query:1", "fetching:0", "fetching:1"];

interface Step {
  readonly views: readonly (View | undefined)[];
  readonly fetchingViews: readonly FetchingView[];
  readonly asked: readonly number[];
  readonly errors: readonly ErrorReport[];
  readonly action: boolean;
  readonly catchUp: readonly CatchUpSlot[];
  readonly unshared: readonly number[];
  readonly queryOutcome?: QueryOutcome;
}

interface Expected {
  readonly steps: readonly Step[];
  readonly reached: ReadonlySet<string>;
  readonly blocked: boolean;
}

type Settled =
  | { readonly kind: "empty" }
  | {
      readonly kind: "data";
      readonly data: Content;
      readonly at: number;
      readonly invalidated?: true;
      readonly removed?: true;
    }
  | { readonly kind: "failed"; readonly error: string; readonly at: number };

interface FetchCall {
  readonly input: Input;
  readonly ordinal: number;
  answered: boolean;
}

interface EntryModel {
  settled: Settled;
  sinceClear: readonly Content[];
  fetch: FetchCall | undefined;
  readonly observers: Set<number>;
  gcAt: number | undefined;
  mark: boolean;
}

type Phase = "pending" | "shown" | "hidden" | "error";

interface QuerySlotModel {
  readonly index: 0 | 1;
  readonly slotId: "query:0" | "query:1";
  readonly config: QuerySlotConfig;
  inputs: readonly Input[];
  staleTime: number;
  mounted: boolean;
  phase: Phase;
  observing: boolean;
  observed: readonly Input[];
  waitingFor: readonly FetchCall[];
  error: string;
  base: readonly ResultView[] | undefined;
  unheld: "since clear" | "any" | undefined;
  heldChange: boolean;
}

interface FetchingSlotModel {
  readonly index: 0 | 1;
  readonly slotId: "fetching:0" | "fetching:1";
  readonly config: FetchingSlotConfig;
  scope: FetchingScope;
  mounted: boolean;
  base: boolean | undefined;
  urgent: boolean | undefined;
  heldChange: boolean;
  switchOutsideAction: { readonly step: number; readonly scopeFetching: boolean } | undefined;
}

function given<T>(value: T | Absent, fallback: T): T {
  return value === "absent" ? fallback : value;
}

function matchesFetchingScope(scope: FetchingScope, id: Input): boolean {
  return scope === 1 || scope === 2 ? scope === id : true;
}

function sameContent(a: Content, b: Content): boolean {
  return a.id === b.id && a.title === b.title && a.rev === b.rev;
}

// The model is a step function over a model cache and model components:
// - `isStale`: empty or invalidated data is stale, and other data once it is older than its
//   staleTime and at least a second old; a failure is stale after a second or once invalidate marks
//   it; removed data never is.
// - `viewOf`: with no Action running a component shows the latest cache. During an Action it shows
//   `base`, what it showed when the Action started or first committed during it. A component shown
//   during an Action after clear() emptied its entries renders outside the transition, from the
//   cache of that moment, so it shows data each entry held since the clear() (`sinceClear`), and the
//   latest when the parent renders it. React decides what a component that switches entries during
//   an Action renders, so `unheld: "any"` leaves only "shown" to compare.
// - `shownFetchingOf`: during an Action a `useIsFetching` component shows `base`, replaced by
//   `urgent` when a change arrives outside the transition: a fetch that starts, or clear().
// - `waitingFor`: the fetches a component suspended on since it last committed. React renders it
//   again when any of them ends, also one that an earlier render suspended on, and a render that
//   suspends adds the fetch of its first entry without data.
// - `catchUp`: the components allowed one render with unchanged values at this step, the
//   catch-ups that the renders law lists.
// - `unshared`: the `useQuery` and `useQueries` components that may show an equal value as a new
//   object at this step, at the end of an Action after the cache held a different value for their
//   entries.
// - `blocked`: a render that throws to an Error Boundary during an Action. The limits exclude these
//   histories, and `historiesFor` drops them from the arbitrary.
function evaluate(history: History): Expected {
  const reach = new Set<string>();
  const cache = new Map<Input, EntryModel>();
  const calls: FetchCall[] = [];

  const server = new Map<Input, { title: string; rev: number }>([
    [1, { title: "a", rev: 1 }],
    [2, { title: "b", rev: 1 }],
  ]);

  let now = T0;
  let sets = 0;
  let clears = 0;
  let inAction = false;
  let blocked = false;
  const steps: Step[] = [];
  let catchUp: CatchUpSlot[] = [];
  let unshared: number[] = [];
  let stepErrors: ErrorReport[] = [];
  let queryOutcome: QueryOutcome | undefined;

  const clientStaleTime = given(history.clientStaleTime, 0);
  const definitionStaleTime = given(history.definitionStaleTime, clientStaleTime);
  const gcDelay = Math.max(MIN_TIME, given(history.gcTime, DEFAULT_GC));

  const slots: QuerySlotModel[] = history.slots.map((config, index) => {
    const slotIndex: 0 | 1 = index === 0 ? 0 : 1;
    const slotId: "query:0" | "query:1" = index === 0 ? "query:0" : "query:1";

    return {
      index: slotIndex,
      slotId,
      config,
      inputs: config.kind === "queries" ? [1, 2] : [config.input],
      staleTime: given(config.staleTime, definitionStaleTime),
      mounted: false,
      phase: "pending",
      observing: false,
      observed: [],
      waitingFor: [],
      error: "",
      base: undefined,
      unheld: undefined,
      heldChange: false,
    };
  });

  const fetchingSlots: FetchingSlotModel[] = history.fetchingSlots.map((config, index) => {
    const fIndex: 0 | 1 = index === 0 ? 0 : 1;
    const slotId: "fetching:0" | "fetching:1" = index === 0 ? "fetching:0" : "fetching:1";

    return {
      index: fIndex,
      slotId,
      config,
      scope: config.scope,
      mounted: false,
      base: undefined,
      urgent: undefined,
      heldChange: false,
      switchOutsideAction: undefined,
    };
  });

  let turnStartedFetching: boolean[] | undefined;
  let turnClearedFetching: boolean[] | undefined;

  const contentOf = (id: Input): Content => {
    const current = server.get(id) ?? { title: "", rev: 0 };

    return { id, title: current.title, rev: current.rev };
  };

  const build = (id: Input): EntryModel => {
    const existing = cache.get(id);

    if (existing !== undefined) {
      return existing;
    }

    const created: EntryModel = {
      settled: { kind: "empty" },
      sinceClear: [],
      fetch: undefined,
      observers: new Set(),
      gcAt: undefined,
      mark: false,
    };

    cache.set(id, created);

    return created;
  };

  const currentFetching = (scope: FetchingScope): boolean => {
    return ([1, 2] as const).some((id) => {
      return matchesFetchingScope(scope, id) && cache.get(id)?.fetch !== undefined;
    });
  };

  const shownFetchingOf = (fSlot: FetchingSlotModel): boolean => {
    if (!inAction || fSlot.base === undefined) {
      return currentFetching(fSlot.scope);
    }

    return fSlot.urgent ?? fSlot.base;
  };

  const scheduleGc = (entry: EntryModel) => {
    if (entry.observers.size > 0 || entry.fetch !== undefined) {
      entry.gcAt = undefined;

      return;
    }

    if (entry.settled.kind === "data" && entry.settled.removed === true) {
      entry.gcAt = now;

      return;
    }

    entry.gcAt = gcDelay === Infinity ? undefined : now + gcDelay;
  };

  const collect = () => {
    for (const [id, entry] of cache) {
      if (entry.gcAt !== undefined && now >= entry.gcAt) {
        reach.add("an entry is collected");
        cache.delete(id);
      }
    }
  };

  const isStale = (entry: EntryModel | undefined, staleTime: number): boolean => {
    if (entry === undefined) {
      return true;
    }

    if (entry.settled.kind === "empty") {
      return true;
    }

    if (entry.settled.kind === "failed") {
      return entry.mark || now - entry.settled.at >= MIN_TIME;
    }

    if (entry.settled.removed === true) {
      return false;
    }

    if (entry.settled.invalidated === true) {
      return true;
    }

    const effective = Math.max(MIN_TIME, staleTime);

    return now - entry.settled.at >= effective;
  };

  const resultsOf = (slot: QuerySlotModel): ResultView[] => {
    return slot.inputs.map((id) => {
      const settled = cache.get(id)?.settled;
      const data = settled?.kind === "data" ? settled.data : { id, title: "", rev: -1 };

      return { data, confirmed: data };
    });
  };

  const isShown = (slot: QuerySlotModel): boolean => {
    return slot.phase === "shown";
  };

  const markUrgentFetchingForEntry = (id: Input, scopeWasFetching: readonly boolean[]) => {
    for (const fSlot of fetchingSlots) {
      if (!fSlot.mounted || !matchesFetchingScope(fSlot.scope, id)) {
        continue;
      }

      if (turnStartedFetching !== undefined) {
        turnStartedFetching[fSlot.index] = true;
      } else if (inAction && fSlot.base !== undefined) {
        reach.add("a fetch starts during an Action");

        if (scopeWasFetching[fSlot.index] !== true && shownFetchingOf(fSlot) && fSlot.heldChange) {
          catchUp.push(fSlot.slotId);
        }

        fSlot.urgent = true;
      }
    }
  };

  const startFetch = (id: Input) => {
    const scopeWasFetching = fetchingSlots.map((fSlot) => {
      return fSlot.mounted && currentFetching(fSlot.scope);
    });

    const entry = build(id);
    const previous = entry.fetch;
    const wasFetching = previous !== undefined;

    const ordinal =
      calls.filter((call) => {
        return call.input === id;
      }).length + 1;

    const call: FetchCall = { input: id, ordinal, answered: false };
    calls.push(call);
    entry.fetch = call;
    entry.gcAt = undefined;
    entry.mark = false;

    for (const slot of slots) {
      slot.waitingFor = slot.waitingFor.map((waited) => {
        return waited === previous ? call : waited;
      });
    }

    if (!wasFetching) {
      markUrgentFetchingForEntry(id, scopeWasFetching);
    }
  };

  const isRunning = (call: FetchCall): boolean => {
    return cache.get(call.input)?.fetch === call;
  };

  const fetchEntry = (id: Input) => {
    if (build(id).fetch === undefined) {
      startFetch(id);
    }
  };

  const setData = (id: Input, content: Content) => {
    const entry = build(id);

    if (entry.settled.kind === "data" && entry.settled.removed === true) {
      reach.add("set writes a removed entry that a component shows");
    }

    entry.fetch = undefined;
    entry.settled = { kind: "data", data: content, at: now };
    entry.sinceClear = [...entry.sinceClear, content];
    entry.mark = false;
    scheduleGc(entry);
  };

  const unobserve = (slot: QuerySlotModel) => {
    slot.observing = false;

    for (const id of slot.observed) {
      const entry = cache.get(id);

      if (entry !== undefined) {
        entry.observers.delete(slot.index);
        scheduleGc(entry);
      }
    }
  };

  const subscribe = (slot: QuerySlotModel) => {
    slot.observing = true;
    slot.observed = slot.inputs;

    for (const id of slot.inputs) {
      const entry = build(id);
      entry.observers.add(slot.index);

      if (entry.gcAt !== undefined) {
        reach.add("a component shows an entry again before it is collected");
      }

      entry.gcAt = undefined;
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
      } else if (
        entry?.settled.kind === "data" &&
        entry.settled.removed !== true &&
        now - entry.settled.at >= MIN_TIME
      ) {
        reach.add("data a second old within its staleTime is not fetched on mount");
      }
    }
  };

  const commit = (slot: QuerySlotModel, deferred = false) => {
    const revealed = slot.phase === "hidden";
    const switched = slot.observing && slot.observed.join(",") !== slot.inputs.join(",");
    slot.phase = "shown";
    slot.waitingFor = [];

    if (inAction && (revealed || switched)) {
      if (!switched) {
        reach.add("a component shows again after clear() during an Action");
      }

      slot.unheld = switched ? "any" : "since clear";
    } else if (inAction && !slot.observing) {
      reach.add("a component commits during an Action");
      slot.base = resultsOf(slot);
      slot.heldChange = false;
    }

    if ((switched || revealed) && !inAction) {
      catchUp.push(slot.slotId);
    }

    if (switched) {
      unobserve(slot);
    }

    if (!slot.observing && !deferred) {
      subscribe(slot);
    }
  };

  const toBoundary = (slot: QuerySlotModel, error: string) => {
    blocked ||= inAction;
    slot.phase = "error";
    slot.error = error;
    slot.waitingFor = [];

    if (slot.observing) {
      unobserve(slot);
    }
  };

  const fetchMissing = (slot: QuerySlotModel, retrying: boolean): boolean => {
    for (const id of slot.inputs) {
      const entry = cache.get(id);

      if (entry?.settled.kind === "data" || entry?.fetch !== undefined) {
        if (entry.settled.kind === "failed" && !isStale(entry, 0)) {
          reach.add("a component waits for the fetch that runs after a recent failure");
        }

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

  const renderSlot = (slot: QuerySlotModel, retrying = false, deferred = false) => {
    if (!fetchMissing(slot, retrying)) {
      return;
    }

    const missing = slot.inputs.find((id) => {
      return cache.get(id)?.settled.kind !== "data";
    });

    if (missing === undefined) {
      commit(slot, deferred);

      return;
    }

    if (slot.inputs.length > 1 && missing === slot.inputs[1]) {
      reach.add("useQueries waits on its second entry");
    }

    slot.phase = slot.observing ? "hidden" : "pending";
    const waited = cache.get(missing)?.fetch;

    slot.waitingFor = [
      ...slot.waitingFor.filter((call) => {
        return isRunning(call) && call !== waited;
      }),
      ...(waited === undefined ? [] : [waited]),
    ];
  };

  const renderRoot = () => {
    for (const slot of slots) {
      if (slot.mounted && (slot.phase === "pending" || slot.phase === "hidden")) {
        renderSlot(slot);
      }
    }
  };

  const settle = () => {
    for (;;) {
      const ready = slots.find((slot) => {
        return (
          slot.mounted &&
          (slot.phase === "pending" || slot.phase === "hidden") &&
          slot.waitingFor.some((call) => {
            return !isRunning(call);
          })
        );
      });

      if (ready === undefined) {
        break;
      }

      if (
        ready.waitingFor.slice(0, -1).some((call) => {
          return !isRunning(call);
        })
      ) {
        reach.add("a component that suspended again wakes when an earlier fetch ends");
      }

      renderSlot(ready);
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

  const unmount = (slot: QuerySlotModel) => {
    if (slot.observing) {
      unobserve(slot);
    }

    slot.mounted = false;
    slot.phase = "pending";
    slot.waitingFor = [];
    slot.base = undefined;
    slot.unheld = undefined;
    slot.heldChange = false;
  };

  const mount = (slot: QuerySlotModel) => {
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

  const unmountFetching = (fSlot: FetchingSlotModel) => {
    fSlot.mounted = false;
    fSlot.base = undefined;
    fSlot.urgent = undefined;
    fSlot.heldChange = false;
  };

  // Whether the parent renders the components in this step.
  let parentRendered = false;

  const viewOf = (slot: QuerySlotModel): View | undefined => {
    if (!slot.mounted) {
      return { status: "unmounted" };
    }

    if (slot.phase === "error") {
      return { status: "error", error: slot.error };
    }

    if (slot.phase !== "shown") {
      return { status: "loading" };
    }

    if (slot.unheld === "any") {
      return { status: "shown", results: undefined };
    }

    if (slot.unheld === "since clear") {
      return {
        status: "shown",
        sinceClear: slot.inputs.map((id) => {
          const held = cache.get(id)?.sinceClear ?? [];

          return parentRendered ? held.slice(-1) : held;
        }),
      };
    }

    const latest = resultsOf(slot);

    if (!inAction || slot.base === undefined) {
      return { status: "shown", results: latest };
    }

    const differsFromLatest = slot.base.some((result, index) => {
      const next = latest[index];

      return next === undefined || !sameContent(result.data, next.data);
    });

    if (differsFromLatest) {
      reach.add("an Action holds a change");
      slot.heldChange = true;
    }

    return { status: "shown", results: slot.base };
  };

  const viewOfFetching = (fSlot: FetchingSlotModel): FetchingView => {
    if (!fSlot.mounted) {
      return { status: "unmounted" };
    }

    const latest = currentFetching(fSlot.scope);

    if (!inAction || fSlot.base === undefined) {
      return { status: "shown", fetching: latest };
    }

    const shown = fSlot.urgent ?? fSlot.base;

    if (shown !== latest) {
      reach.add("an Action holds a change");
      fSlot.heldChange = true;
    }

    return { status: "shown", fetching: shown };
  };

  const askedOf = (id: Input) => {
    return calls.filter((call) => {
      return call.input === id;
    }).length;
  };

  const record = () => {
    const noQueryMounted = slots.every((slot) => {
      return !slot.mounted;
    });

    const anyFetchingMounted = fetchingSlots.some((fSlot) => {
      return fSlot.mounted;
    });

    if (noQueryMounted && anyFetchingMounted) {
      reach.add("useIsFetching stays passive without query observers");
    }

    const recorded: Step =
      queryOutcome === undefined
        ? {
            views: slots.map(viewOf),
            fetchingViews: fetchingSlots.map(viewOfFetching),
            asked: [askedOf(1), askedOf(2)],
            errors: stepErrors,
            action: inAction,
            catchUp,
            unshared,
          }
        : {
            views: slots.map(viewOf),
            fetchingViews: fetchingSlots.map(viewOfFetching),
            asked: [askedOf(1), askedOf(2)],
            errors: stepErrors,
            action: inAction,
            catchUp,
            unshared,
            queryOutcome,
          };

    steps.push(recorded);
    catchUp = [];
    unshared = [];
    stepErrors = [];
    queryOutcome = undefined;
  };

  for (const id of history.seeds) {
    setData(id, contentOf(id));
  }

  for (const slot of slots) {
    if (slot.config.mounted) {
      slot.mounted = true;
      renderSlot(slot);

      if (isShown(slot)) {
        reach.add("a component mounts with data at the first render");
      }
    }
  }

  for (const fSlot of fetchingSlots) {
    if (fSlot.config.mounted) {
      fSlot.mounted = true;
    }
  }

  settle();
  record();

  const answerCall = (call: FetchCall, result: ActionOf<"answer">["result"]) => {
    call.answered = true;
    const { input } = call;
    const entry = cache.get(input);

    if (entry?.fetch !== call) {
      reach.add("an aborted fetch's answer is dropped");

      return;
    }

    entry.fetch = undefined;

    if (result === "data") {
      setData(input, contentOf(input));

      return;
    }

    const label = result === "failure" ? `${input}#${call.ordinal}` : "undefined";
    const hasData = entry.settled.kind === "data";
    stepErrors.push({ label, hasData });

    if (hasData) {
      reach.add("a refetch fails with data");
      scheduleGc(entry);

      return;
    }

    entry.settled = { kind: "failed", error: label, at: now };
    scheduleGc(entry);

    for (const slot of slots) {
      if (
        slot.mounted &&
        slot.observing &&
        slot.phase === "hidden" &&
        slot.inputs.includes(input) &&
        !slot.waitingFor.some((waited) => {
          return waited.input === input;
        })
      ) {
        reach.add("useQueries throws while it waits on another entry");
        renderSlot(slot);
      }
    }
  };

  const answer = (step: ActionOf<"answer">) => {
    const call = calls.find((candidate) => {
      return candidate.input === step.input && !candidate.answered;
    });

    if (call !== undefined) {
      answerCall(call, step.result);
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

  const clearEntries = () => {
    clears += 1;

    for (const slot of slots) {
      if (slot.mounted && slot.observing && slot.phase === "hidden") {
        reach.add("clear() reaches a component that waits in its fallback");
      }

      const switchedInFallback =
        slot.mounted &&
        slot.observing &&
        slot.phase === "hidden" &&
        slot.observed.join(",") !== slot.inputs.join(",");

      if (
        switchedInFallback &&
        slot.observed.some((id) => {
          return cache.get(id)?.settled.kind === "data";
        })
      ) {
        reach.add("clear() empties the entry a component showed before it switched and suspended");
        catchUp.push(slot.slotId);
      }
    }

    for (const fSlot of fetchingSlots) {
      if (fSlot.mounted && currentFetching(fSlot.scope) && turnClearedFetching !== undefined) {
        turnClearedFetching[fSlot.index] = true;
      }
    }

    for (const [id, entry] of cache) {
      entry.fetch = undefined;
      entry.gcAt = undefined;

      if (entry.observers.size === 0) {
        cache.delete(id);
      } else {
        entry.settled = { kind: "empty" };
        entry.sinceClear = [];
        entry.mark = false;
      }
    }
  };

  const clear = () => {
    if (inAction) {
      reach.add("clear() during an Action");
    }

    const wasFetching = fetchingSlots.map((fSlot) => {
      return fSlot.mounted && currentFetching(fSlot.scope);
    });

    clearEntries();

    for (const slot of slots) {
      if (slot.mounted && slot.observing) {
        renderSlot(slot);
      }
    }

    for (const fSlot of fetchingSlots) {
      if (fSlot.mounted && inAction && fSlot.base !== undefined) {
        const nowFetching = currentFetching(fSlot.scope);

        if (wasFetching[fSlot.index] === true || nowFetching) {
          if (nowFetching && fSlot.heldChange && shownFetchingOf(fSlot)) {
            reach.add(
              "clear() starts a fetch while useIsFetching shows true and an Action holds its change"
            );
          }

          fSlot.urgent = nowFetching;

          if (wasFetching[fSlot.index] === true && !nowFetching) {
            reach.add("clear() turns useIsFetching false during an Action");
          }
        }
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

  const flushFetchingSlot = (fSlot: FetchingSlotModel, started: boolean, cleared: boolean) => {
    if (!fSlot.mounted) {
      return;
    }

    const next = currentFetching(fSlot.scope);

    if (
      !inAction &&
      (started || cleared) &&
      fSlot.switchOutsideAction?.step === steps.length - 1 &&
      fSlot.switchOutsideAction.scopeFetching === next
    ) {
      reach.add(
        "useIsFetching switches scopes, then the next step starts and ends a fetch of its new scope in one turn"
      );
    }

    if (!inAction || fSlot.base === undefined) {
      return;
    }

    if ((started && next) || cleared) {
      if (shownFetchingOf(fSlot) === next && fSlot.heldChange) {
        catchUp.push(fSlot.slotId);
      }

      if (shownFetchingOf(fSlot) !== next && fSlot.heldChange) {
        reach.add(
          "one turn starts and ends a fetch while an Action holds a change of useIsFetching"
        );
      }

      fSlot.urgent = next;
    } else if (started && !next && shownFetchingOf(fSlot)) {
      reach.add(
        "one turn starts and ends a fetch without clear() while useIsFetching shows true during an Action"
      );
    }
  };

  const flushTurnUrgentFetching = (
    startedFlags: readonly boolean[],
    clearedFlags: readonly boolean[]
  ) => {
    for (const fSlot of fetchingSlots) {
      flushFetchingSlot(
        fSlot,
        startedFlags[fSlot.index] === true,
        clearedFlags[fSlot.index] === true
      );
    }
  };

  const withTurnCoalescing = (run: () => void) => {
    const started = [false, false];
    const cleared = [false, false];
    turnStartedFetching = started;
    turnClearedFetching = cleared;

    try {
      run();
    } finally {
      turnStartedFetching = undefined;
      turnClearedFetching = undefined;
    }

    flushTurnUrgentFetching(started, cleared);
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

    for (const slot of mounting) {
      if (isShown(slot) && !slot.observing) {
        subscribe(slot);
      }
    }
  };

  const writeBeforeMount = (
    write: ActionOf<"toggle">["writeBeforeSubscribe"],
    slot: QuerySlotModel,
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

    if (write === "clear") {
      reach.add("the cache changes between a render and its mount");

      const hadData =
        isShown(slot) &&
        slot.inputs.some((id) => {
          return cache.get(id)?.settled.kind === "data";
        });

      clear();

      return hadData;
    }

    return false;
  };

  const toggle = (step: ActionOf<"toggle">, slot: QuerySlotModel) => {
    if (slot.mounted) {
      unmount(slot);
      renderRoot();

      return;
    }

    const first = slot.inputs[0] ?? 1;
    let becameEmpty = false;

    withTurnCoalescing(() => {
      renderRoot();
      mount(slot);
      becameEmpty = writeBeforeMount(step.writeBeforeSubscribe, slot, first);
    });

    if (isShown(slot) && !slot.observing) {
      withTurnCoalescing(() => {
        subscribe(slot);

        if (step.writeBeforeSubscribe === "clear" && becameEmpty) {
          renderSlot(slot);
        }

        if (step.writeBeforeSubscribe === "remove then set") {
          sets += 1;
          setData(first, { id: first, title: `set ${sets}`, rev: 100 + sets });
        }
      });

      if (step.writeBeforeSubscribe === "remove then set" && becameEmpty) {
        catchUp.push(slot.slotId, slot.slotId, slot.slotId, slot.slotId);

        if (inAction) {
          slot.unheld = "any";
        }
      }
    } else if (step.writeBeforeSubscribe === "remove then set") {
      sets += 1;
      setData(first, { id: first, title: `set ${sets}`, rev: 100 + sets });
    }
  };

  const writeFetchingTarget = (
    write: ActionOf<"toggle fetching">["writeBeforeSubscribe"],
    target: Input
  ) => {
    if (write === "set") {
      sets += 1;
      setData(target, { id: target, title: `set ${sets}`, rev: 100 + sets });
    } else if (write === "invalidate") {
      invalidate(target);
    } else if (write === "clear") {
      clear();
    }
  };

  const toggleFetching = (step: ActionOf<"toggle fetching">, fSlot: FetchingSlotModel) => {
    const target: Input = fSlot.scope === 2 ? 2 : 1;

    if (fSlot.mounted) {
      withTurnCoalescing(() => {
        const before = currentFetching(fSlot.scope);
        unmountFetching(fSlot);
        renderRoot();
        writeFetchingTarget(step.writeBeforeSubscribe, target);

        if (currentFetching(fSlot.scope) !== before) {
          reach.add("the commit that unmounts useIsFetching changes what it observes");
        }
      });

      return;
    }

    if (inAction) {
      reach.add("a component mounts during an Action");
    }

    let rendered = false;
    let clearsBefore = clears;

    withTurnCoalescing(() => {
      renderRoot();
      rendered = currentFetching(fSlot.scope);
      clearsBefore = clears;
      fSlot.mounted = true;

      if (step.writeBeforeSubscribe !== "none") {
        reach.add("the cache changes between a render and its mount");
      }

      if (step.writeBeforeSubscribe === "set" && rendered) {
        reach.add(
          inAction
            ? "a fetch ends between a render and its mount during an Action"
            : "a fetch ends between a render and its mount"
        );
      }

      writeFetchingTarget(step.writeBeforeSubscribe, target);
    });

    const latest = currentFetching(fSlot.scope);

    if (inAction) {
      fSlot.base = rendered;
      fSlot.urgent = undefined;
      fSlot.heldChange = false;

      if (!rendered && latest) {
        reach.add("a fetch starts between a render and its mount during an Action");
        fSlot.urgent = true;
      } else if (rendered && !latest) {
        if (clears === clearsBefore) {
          fSlot.heldChange = true;
        } else {
          fSlot.urgent = false;
        }
      }
    }
  };

  const mountInTransition = (step: ActionOf<"mount in a transition">) => {
    const slot = slots[step.slot];

    if (slot === undefined || slot.mounted || inAction) {
      return;
    }

    const since = calls.length;

    withTurnCoalescing(() => {
      renderRoot();
      mount(slot);
    });

    if (isShown(slot) && !slot.observing) {
      subscribe(slot);
    }

    if (step.answers === "later") {
      return;
    }

    const waited = !isShown(slot);

    for (;;) {
      const call = calls.slice(since).find((candidate) => {
        return !candidate.answered;
      });

      if (call === undefined) {
        break;
      }

      answerCall(call, "data");
      settle();
    }

    if (waited && isShown(slot)) {
      reach.add("a component mounts in a transition and fn answers at once");
    }
  };

  const retry = (step: ActionOf<"retry">) => {
    const slot = slots[step.slot];

    if (slot?.mounted === true && slot.phase === "error") {
      renderSlot(slot, true);
    }
  };

  const toggleQueryAndFetching = () => {
    const [qSlot] = slots;
    const [fSlot] = fetchingSlots;

    if (qSlot === undefined || fSlot === undefined) {
      return;
    }

    const mountingBoth = !qSlot.mounted && !fSlot.mounted;

    if (qSlot.mounted) {
      unmount(qSlot);
    } else {
      mount(qSlot);
    }

    let renderedFetching = false;
    let clearsBefore = clears;

    if (fSlot.mounted) {
      unmountFetching(fSlot);
    } else {
      renderedFetching = currentFetching(fSlot.scope);
      clearsBefore = clears;
      fSlot.mounted = true;
    }

    if (qSlot.mounted && isShown(qSlot) && !qSlot.observing) {
      subscribe(qSlot);
    }

    if (fSlot.mounted && inAction && fSlot.base === undefined) {
      const latest = currentFetching(fSlot.scope);
      fSlot.base = renderedFetching;
      fSlot.urgent = undefined;
      fSlot.heldChange = false;

      if (!renderedFetching && latest) {
        reach.add("a fetch starts between a render and its mount during an Action");
        fSlot.urgent = true;
      } else if (renderedFetching && !latest) {
        if (clears === clearsBefore) {
          fSlot.heldChange = true;
        } else {
          fSlot.urgent = false;
        }
      }
    }

    if (mountingBoth && inAction) {
      reach.add("a query and fetching observer mount together during an Action");
    }
  };

  const switchEntry = (slot: QuerySlotModel) => {
    slot.inputs = [slot.inputs[0] === 1 ? 2 : 1];

    if (slot.mounted && slot.phase !== "error") {
      reach.add(
        inAction ? "a component switches entries during an Action" : "a component switches entries"
      );
      renderSlot(slot);
    }
  };

  const switchFetching = (fSlot: FetchingSlotModel, next: FetchingScope) => {
    if (fSlot.scope === next) {
      return;
    }

    fSlot.scope = next;

    if (!fSlot.mounted) {
      return;
    }

    reach.add("a fetching observer switches scopes");

    if (inAction) {
      if (fSlot.heldChange) {
        reach.add(
          "useIsFetching switches scopes while an Action holds a change of its previous scope"
        );

        if (currentFetching(next)) {
          reach.add(
            "useIsFetching switches to a fetching scope while an Action holds a change of its previous scope"
          );
        }
      }

      fSlot.base = currentFetching(next);
      fSlot.urgent = undefined;
    } else {
      catchUp.push(fSlot.slotId);
      fSlot.switchOutsideAction = { step: steps.length, scopeFetching: currentFetching(next) };
    }
  };

  const parentRenders = () => {
    const holdsQuery = slots.some((slot) => {
      return slot.mounted && isShown(slot) && slot.heldChange;
    });

    const holdsFetching = fetchingSlots.some((fSlot) => {
      return fSlot.mounted && fSlot.heldChange;
    });

    if (inAction && holdsQuery) {
      reach.add("the parent renders while an Action holds a change of useQuery");
    }

    if (inAction && holdsFetching) {
      reach.add("the parent renders while an Action holds a change of useIsFetching");
    }
  };

  const changeStaleTime = (step: ActionOf<"change staleTime">) => {
    const slot = slots[step.slot];

    if (slot !== undefined) {
      const staleTime = given(step.staleTime, definitionStaleTime);

      if (slot.mounted && isShown(slot) && slot.staleTime !== staleTime) {
        reach.add("the staleTime of a shown component changes");
      }

      slot.staleTime = staleTime;
    }

    parentRenders();
  };

  const startAction = () => {
    if (inAction) {
      return;
    }

    inAction = true;

    for (const slot of slots) {
      if (slot.mounted && slot.phase === "shown") {
        slot.base = resultsOf(slot);
        slot.unheld = undefined;
        slot.heldChange = false;
      }
    }

    for (const fSlot of fetchingSlots) {
      if (fSlot.mounted) {
        fSlot.base = currentFetching(fSlot.scope);
        fSlot.urgent = undefined;
        fSlot.heldChange = false;
      }
    }
  };

  const endAction = () => {
    inAction = false;

    unshared = slots.flatMap((slot) => {
      return slot.mounted && isShown(slot) && slot.heldChange ? [slot.index] : [];
    });

    for (const index of unshared) {
      const slot = slots[index];
      const latest = slot === undefined ? [] : resultsOf(slot);

      const returned = slot?.base?.every((result, position) => {
        const next = latest[position];

        return next !== undefined && sameContent(result.data, next.data);
      });

      if (returned === true) {
        reach.add("an Action ends after the cache returns to the value a component showed");
      }
    }

    catchUp = [
      ...slots.flatMap((slot) => {
        return slot.unheld !== undefined || slot.heldChange ? [slot.slotId] : [];
      }),
      ...fetchingSlots.flatMap((fSlot) => {
        return fSlot.heldChange ? [fSlot.slotId] : [];
      }),
    ];

    for (const slot of slots) {
      slot.base = undefined;
      slot.unheld = undefined;
      slot.heldChange = false;
    }

    for (const fSlot of fetchingSlots) {
      fSlot.base = undefined;
      fSlot.urgent = undefined;
      fSlot.heldChange = false;
    }
  };

  const rendersRoot = (step: Action): boolean => {
    return (
      step.kind === "toggle both" ||
      step.kind === "toggle query and fetching" ||
      step.kind === "retry" ||
      step.kind === "parent renders" ||
      step.kind === "change staleTime" ||
      (step.kind === "switch" && slots[step.slot]?.config.kind === "query") ||
      (step.kind === "switch fetching" && fetchingSlots[step.slot]?.scope !== step.scope)
    );
  };

  const syncFail = (id: Input) => {
    const scopeWasFetching = fetchingSlots.map((fSlot) => {
      return fSlot.mounted && currentFetching(fSlot.scope);
    });

    const entry = build(id);
    const wasFetching = entry.fetch !== undefined;

    if (!wasFetching) {
      markUrgentFetchingForEntry(id, scopeWasFetching);
    }

    const ordinal =
      calls.filter((candidate) => {
        return candidate.input === id;
      }).length + 1;

    calls.push({ input: id, ordinal, answered: true });
    entry.fetch = undefined;
    entry.mark = false;
    const hasData = entry.settled.kind === "data";
    const label = `${id}#${ordinal}`;
    stepErrors.push({ label, hasData });

    if (!hasData) {
      entry.settled = { kind: "failed", error: label, at: now };
    }

    scheduleGc(entry);
  };

  // clear() makes the turn's delivery urgent, so a component whose entries have data again by the
  // end of the turn renders outside the transition with that data, and an Action holds it like any
  // data the component shows.
  const renderClearedSlots = () => {
    for (const slot of slots) {
      if (!slot.mounted || !slot.observing) {
        continue;
      }

      if (
        slot.inputs.some((entryId) => {
          return cache.get(entryId)?.settled.kind !== "data";
        })
      ) {
        renderSlot(slot);
      } else if (inAction) {
        reach.add("clear() and set in one turn reach a component during an Action");
        renderSlot(slot);

        if (slot.unheld !== "any") {
          slot.heldChange ||= slot.unheld !== undefined;
          slot.unheld = undefined;
          slot.base = resultsOf(slot);
        }
      }
    }
  };

  const burst = (step: ActionOf<"burst">) => {
    const id = step.input;
    const entry = cache.get(id);
    const hadFetch = entry?.fetch !== undefined;
    const observed = (entry?.observers.size ?? 0) > 0;

    withTurnCoalescing(() => {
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
          const validTarget =
            entry !== undefined &&
            !(entry.settled.kind === "data" && entry.settled.removed === true) &&
            (observed || hadFetch);

          invalidate(id);
          sets += 1;
          setData(id, { id, title: `set ${sets}`, rev: 100 + sets });

          if (inAction && validTarget) {
            reach.add("invalidate and set coalesce in one turn during an Action");
          }

          break;
        }

        case "clear, online, then set": {
          clearEntries();
          refetchOnEvent({ kind: "online" });
          sets += 1;
          setData(id, { id, title: `set ${sets}`, rev: 100 + sets });
          renderClearedSlots();

          if (observed && given(history.refetchOnReconnect, true)) {
            reach.add("reconnect refetches a cleared entry before set restores it");
          }

          break;
        }

        case "clear, fail, wait, online, then set": {
          clearEntries();
          syncFail(id);
          now += MIN_TIME;
          collect();
          refetchOnEvent({ kind: "online" });
          sets += 1;
          setData(id, { id, title: `set ${sets}`, rev: 100 + sets });
          renderClearedSlots();

          if (observed && given(history.refetchOnReconnect, true)) {
            reach.add("reconnect refetches a failed entry after a second");
          }

          break;
        }

        default: {
          break;
        }
      }
    });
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

    if (step.mode === "clear and set while it waits") {
      if (!fresh && entry.observers.size > 0) {
        reach.add("clear() and set end a client.query that waits on an entry a component shows");
      }

      withTurnCoalescing(() => {
        if (!fresh) {
          fetchEntry(id);
        }

        clearEntries();
        sets += 1;
        setData(id, { id, title: `set ${sets}`, rev: 100 + sets });
        renderClearedSlots();
      });

      queryOutcome = fresh ? { kind: "data", data: cached.data } : { kind: "aborted" };

      return;
    }

    if (step.mode === "clear and remove while it waits") {
      withTurnCoalescing(() => {
        clearEntries();
        fetchEntry(id);
        remove(id);

        if (cache.has(id)) {
          reach.add("remove ends a client.query that waits on an entry a component shows");
        }

        renderClearedSlots();
      });

      queryOutcome = { kind: "aborted" };

      return;
    }

    withTurnCoalescing(() => {
      if (step.mode === "clear then set") {
        clearEntries();
        fetchEntry(id);
        sets += 1;
        const written = { id, title: `set ${sets}`, rev: 100 + sets };
        setData(id, written);
        queryOutcome = { kind: "data", data: written };
        renderClearedSlots();

        return;
      }

      clearEntries();
      syncFail(id);
      remove(id);
      const settled = cache.get(id)?.settled;
      queryOutcome =
        settled?.kind === "failed"
          ? { kind: "error", message: settled.error }
          : { kind: "aborted" };
      renderClearedSlots();
    });
  };

  const stepCache = (step: CacheAction) => {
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
        for (const id of step.scope === "all" ? ([1, 2] as const) : [step.scope]) {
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

  const stepComponents = (step: ComponentAction) => {
    switch (step.kind) {
      case "toggle": {
        const slot = slots[step.slot];

        if (slot !== undefined) {
          toggle(step, slot);
        }

        break;
      }

      case "toggle both": {
        toggleBoth();
        break;
      }

      case "toggle fetching": {
        const fSlot = fetchingSlots[step.slot];

        if (fSlot !== undefined) {
          toggleFetching(step, fSlot);
        }

        break;
      }

      case "toggle query and fetching": {
        toggleQueryAndFetching();
        break;
      }

      case "mount in a transition": {
        mountInTransition(step);
        break;
      }

      case "retry": {
        retry(step);
        break;
      }

      case "switch": {
        const slot = slots[step.slot];

        if (slot?.config.kind === "query") {
          switchEntry(slot);
        }

        break;
      }

      case "switch fetching": {
        const fSlot = fetchingSlots[step.slot];

        if (fSlot !== undefined) {
          switchFetching(fSlot, step.scope);
        }

        break;
      }

      case "parent renders": {
        parentRenders();
        break;
      }

      case "change staleTime": {
        changeStaleTime(step);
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
    const rerenders = rendersRoot(step);
    parentRendered = step.kind === "parent renders";

    if (isCacheAction(step)) {
      stepCache(step);
    } else {
      stepComponents(step);
    }

    if (rerenders) {
      renderRoot();
    }

    if (inAction) {
      for (const fSlot of fetchingSlots) {
        if (
          fSlot.mounted &&
          fSlot.base !== undefined &&
          shownFetchingOf(fSlot) !== currentFetching(fSlot.scope)
        ) {
          reach.add("an Action holds a change");
          fSlot.heldChange = true;
        }
      }
    }

    settle();
    record();
  }

  return { steps, reached: reach, blocked };
}

function model(history: History): Expected {
  return evaluate(history);
}

function reached(_: History, __: readonly Observation[], expected: Expected): readonly string[] {
  return [...expected.reached];
}

// React warns about act() in an environment that does not declare itself a test environment.
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

type Item = QueryEntry<Content>;

const RESULT_KEYS = "confirmed,data";

interface Call {
  readonly input: Input;
  readonly ordinal: number;
  readonly resolve: (content: Content | undefined) => void;
  readonly reject: (error: unknown) => void;
  answered: boolean;
}

interface Recorder {
  readonly shown: (
    slot: number,
    instance: string,
    token: WeakKey,
    results: readonly QueryResult<Content>[]
  ) => void;
  readonly loading: (slot: number) => void;
  readonly failed: (slot: number, error: unknown) => void;
  readonly fetching: (slot: number, instance: string, value: boolean) => void;
}

interface Starter {
  current: ((fn: () => Promise<void>) => void) | undefined;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function hasAnyGetter(value: QueryResult<Content>): boolean {
  return Object.values(Object.getOwnPropertyDescriptors(value)).some((descriptor) => {
    return descriptor.get !== undefined || descriptor.set !== undefined;
  });
}

function SingleView({
  slot,
  entry,
  recorder,
}: {
  readonly slot: number;
  readonly entry: Item;
  readonly recorder: Recorder;
  readonly epoch: number;
}): ReactNode {
  const instance = useId();

  const result = useQuery(entry);
  const { data, confirmed } = result;

  useLayoutEffect(() => {
    recorder.shown(slot, instance, result, [result]);
  });

  return `${data.id}:${data.title}:${confirmed.rev}`;
}

const Single = memo(SingleView);

function PairView({
  slot,
  entries,
  recorder,
}: {
  readonly slot: number;
  readonly entries: readonly [Item, Item];
  readonly recorder: Recorder;
  readonly epoch: number;
}): ReactNode {
  const instance = useId();

  const results = useQueries(entries);

  useLayoutEffect(() => {
    recorder.shown(slot, instance, results, results);
  });

  return results
    .map(({ data, confirmed }) => {
      return `${data.id}:${data.title}:${confirmed.rev}`;
    })
    .join("|");
}

const Pair = memo(PairView);

function FetchingProbeView({
  slot,
  scope,
  recorder,
}: {
  readonly slot: number;
  readonly scope: QueryScope | undefined;
  readonly recorder: Recorder;
  readonly epoch: number;
}): ReactNode {
  const instance = useId();

  const fetching = useIsFetching(scope);

  useLayoutEffect(() => {
    recorder.fetching(slot, instance, fetching);
  });

  return String(fetching);
}

const FetchingProbe = memo(FetchingProbeView);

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

function UploadView({ starterRef }: { readonly starterRef: Starter }): ReactNode {
  const [, startAction] = useTransition();

  useLayoutEffect(() => {
    starterRef.current = (fn) => {
      startAction(fn);
    };

    return () => {
      starterRef.current = undefined;
    };
  }, [starterRef, startAction]);

  return null;
}

const Upload = memo(UploadView);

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
  readonly kind: "render" | "reappear" | "loading" | "error" | "props" | "parent";
  readonly instance: number;
  readonly codes: readonly string[];
}

function numbering(): (value: WeakKey | string) => number {
  const numbers = new Map<WeakKey | string, number>();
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
  onError?: (error: unknown, info: { readonly hasData: boolean }) => void;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

let runs = 0;

// The driver renders the real `QueryProvider`, `useQuery`, `useQueries`, and `useIsFetching` in one
// happy-dom root, each query slot in its own Error Boundary and Suspense boundary. Each `fn` call
// either throws at once, for the one `client.query` call an action asks to fail synchronously, or
// returns a promise that only an `answer` action settles, and fake timers move the clock only when
// the history does, so the history alone decides when and how each fetch ends. Each action runs in
// `act`, React settles, and `show` records one `step`: each slot's last committed view, the render
// events since the previous step, the fetch count per entry, and what `queries.onError` received.
// The components record in `useLayoutEffect`, so the driver sees commits, never a render React
// discards. `useId` tells a remount from a render of the same component, and the numbered
// identities of `data` and `confirmed` let the checks see a new object for an equal value.
async function render(
  history: History,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  runs += 1;
  const calls: Call[] = [];
  const labels = new WeakMap<object, string>();
  let stepErrors: ErrorReport[] = [];

  const server = new Map<Input, { title: string; rev: number }>([
    [1, { title: "a", rev: 1 }],
    [2, { title: "b", rev: 1 }],
  ]);

  let sets = 0;
  let syncFailInput: Input | undefined;
  let answerAtOnce = false;

  const labelOf = (value: unknown): string => {
    if (isObject(value)) {
      const labeled = labels.get(value);

      if (labeled !== undefined) {
        return labeled;
      }
    }

    return value instanceof Error ? "undefined" : String(value);
  };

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

      if (answerAtOnce) {
        calls.push({ input: id, ordinal, resolve: () => {}, reject: () => {}, answered: true });

        return Promise.resolve(contentOf(id));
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

  const queries: ClientQueries = {
    onError: (error, { hasData }) => {
      stepErrors.push({ label: labelOf(error), hasData });
    },
  };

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

  const instanceOf = numbering();
  const tokens = new WeakSet();
  const idOf = numbering();

  const codeOf = (value: unknown): string => {
    return isObject(value) ? `#${idOf(value)}` : JSON.stringify(value);
  };

  const latest = new Map<number, ObservedView>();
  const latestFetching = new Map<number, FetchingView>();
  let events: RenderEvent[] = [];
  let badResult = false;

  const recorder: Recorder = {
    shown: (slot, instance, token, results) => {
      const views: ResultView[] = [];
      const codes: string[] = [];

      for (const result of results) {
        const ownKeys = Object.keys(result).toSorted().join(",");
        const getter = hasAnyGetter(result);

        if ((ownKeys !== RESULT_KEYS || getter) && !badResult) {
          badResult = true;
          observe("result-keys", { keys: ownKeys, hasGetter: getter });
        }

        views.push({
          data: structuredClone(result.data),
          confirmed: structuredClone(result.confirmed),
        });
        codes.push(codeOf(result.data), codeOf(result.confirmed));
      }

      const known = tokens.has(token);
      tokens.add(token);
      events.push({
        slot,
        kind: known ? "reappear" : "render",
        instance: instanceOf(instance),
        codes,
      });
      latest.set(slot, { status: "shown", results: views });
    },
    loading: (slot) => {
      events.push({ slot, kind: "loading", instance: 0, codes: [] });
      latest.set(slot, { status: "loading" });
    },
    failed: (slot, error) => {
      events.push({ slot, kind: "error", instance: 0, codes: [] });
      latest.set(slot, { status: "error", error: labelOf(error) });
    },
    fetching: (slot, instance, value) => {
      events.push({ slot, kind: "render", instance: instanceOf(instance), codes: [String(value)] });
      latestFetching.set(slot, { status: "shown", fetching: value });
    },
  };

  const staleTimes = history.slots.map((config) => {
    return config.staleTime;
  });

  const entryOf = (slot: number, id: Input): Item => {
    const staleTime = staleTimes[slot];
    const entry = items.item(id);

    return staleTime === undefined || staleTime === "absent" ? entry : { ...entry, staleTime };
  };

  const scopeValueOf = (scope: FetchingScope): QueryScope | undefined => {
    switch (scope) {
      case 1: {
        return items.item(1);
      }

      case 2: {
        return items.item(2);
      }

      case "definition": {
        return items.item;
      }

      case "namespace": {
        return items;
      }

      case "all": {
        return undefined;
      }

      default: {
        return undefined;
      }
    }
  };

  const inputs: Input[] = history.slots.map((config) => {
    return config.kind === "query" ? config.input : 1;
  });

  const entriesOf = (slot: number): Item[] => {
    return history.slots[slot]?.kind === "queries"
      ? [entryOf(slot, 1), entryOf(slot, 2)]
      : [entryOf(slot, inputs[slot] ?? 1)];
  };

  const entries = history.slots.map((_, slot) => {
    return entriesOf(slot);
  });

  let epoch = 0;

  const elementOf = (slot: number) => {
    const config = history.slots[slot];
    const [first, second] = entries[slot] ?? [];

    if (first === undefined || config === undefined) {
      return null;
    }

    return second === undefined ? (
      <Single slot={slot} entry={first} recorder={recorder} epoch={epoch} />
    ) : (
      <Pair slot={slot} entries={[first, second]} recorder={recorder} epoch={epoch} />
    );
  };

  const fetchingScopes: FetchingScope[] = history.fetchingSlots.map((config) => {
    return config.scope;
  });

  const fetchingElementOf = (fIndex: 0 | 1) => {
    const scope = fetchingScopes[fIndex] ?? "all";
    const slot = fIndex === 0 ? 2 : 3;

    return (
      <FetchingProbe slot={slot} scope={scopeValueOf(scope)} recorder={recorder} epoch={epoch} />
    );
  };

  const contents = history.slots.map((_, slot) => {
    return elementOf(slot);
  });

  const fetchingContents: ReactNode[] = [fetchingElementOf(0), fetchingElementOf(1)];

  const mounted = history.slots.map((config) => {
    return config.mounted;
  });

  const fetchingMounted = history.fetchingSlots.map((config) => {
    return config.mounted;
  });

  const resets = [0, 0];
  const writers: ReactNode[] = [null, null];
  const fetchingWriters: ReactNode[] = [null, null];
  const starterRef: Starter = { current: undefined };
  const upload = <Upload starterRef={starterRef} />;
  let visibility: DocumentVisibilityState = "visible";

  const visibilityState = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => {
    return visibility;
  });

  const tree = () => {
    return (
      <QueryProvider client={client}>
        {contents.map((content, slot) => {
          return mounted[slot] === true ? (
            <Fragment key={`q-${slot}`}>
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
        {fetchingContents.map((content, fIndex) => {
          return fetchingMounted[fIndex] === true ? (
            <Fragment key={`f-${fIndex}`}>
              {content}
              {fetchingWriters[fIndex]}
            </Fragment>
          ) : (
            <Fragment key={`f-${fIndex}-unmounted`}>{fetchingWriters[fIndex]}</Fragment>
          );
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

    const fetchingViews = history.fetchingSlots.map((_, fIndex) => {
      const slot = fIndex === 0 ? 2 : 3;

      return fetchingMounted[fIndex] === true
        ? (latestFetching.get(slot) ?? { status: "nothing" })
        : { status: "unmounted" };
    });

    const asked = [1, 2].map((id) => {
      return calls.filter((call) => {
        return call.input === id;
      }).length;
    });

    const stepRecord =
      queryOutcome === undefined
        ? { views, fetchingViews, asked, errors: stepErrors, events }
        : { views, fetchingViews, asked, errors: stepErrors, events, queryOutcome };

    observe("step", stepRecord);
    events = [];
    stepErrors = [];
    queryOutcome = undefined;
  };

  try {
    for (const id of history.seeds) {
      client.set(items.item(id), contentOf(id));
    }

    root = createRoot(container, { onCaughtError: () => {} });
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
          globalThis.dispatchEvent(new Event("online"));
          setNext(step.input);
          break;
        }

        case "clear, fail, wait, online, then set": {
          client.clear();
          syncFailInput = step.input;

          try {
            void client.query(items.item(step.input)).catch(() => {});
          } finally {
            syncFailInput = undefined;
          }

          vi.advanceTimersByTime(MIN_TIME);
          globalThis.dispatchEvent(new Event("online"));
          setNext(step.input);
          break;
        }

        default: {
          break;
        }
      }
    };

    const driveClientQuery = (step: ActionOf<"client query">) => {
      if (step.mode === "plain") {
        trackQuery(client.query(items.item(step.input)));

        return;
      }

      if (step.mode === "clear then set") {
        client.clear();
        trackQuery(client.query(items.item(step.input)));
        setNext(step.input);

        return;
      }

      if (step.mode === "clear and remove while it waits") {
        client.clear();
        trackQuery(client.query(items.item(step.input)));
        client.remove(items.item(step.input));

        return;
      }

      if (step.mode === "clear and set while it waits") {
        trackQuery(client.query(items.item(step.input)));
        client.clear();
        setNext(step.input);

        return;
      }

      client.clear();
      syncFailInput = step.input;

      try {
        trackQuery(client.query(items.item(step.input)));
      } finally {
        syncFailInput = undefined;
      }

      client.remove(items.item(step.input));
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
          void client.invalidate(step.scope === "all" ? items : items.item(step.scope));
          break;
        }

        case "set": {
          setNext(step.input);
          break;
        }

        case "remove": {
          client.remove(items.item(step.input));
          break;
        }

        case "clear": {
          client.clear();
          break;
        }

        case "visibility": {
          visibility = step.state;
          document.dispatchEvent(new Event("visibilitychange"));
          break;
        }

        case "online": {
          globalThis.dispatchEvent(new Event("online"));
          break;
        }

        case "time": {
          vi.advanceTimersByTime(step.ms);
          break;
        }

        case "burst": {
          driveBurst(step);
          break;
        }

        case "client query": {
          driveClientQuery(step);
          break;
        }

        default: {
          break;
        }
      }
    };

    const toggle = (step: ActionOf<"toggle">) => {
      const nextMounted = mounted[step.slot] !== true;
      mounted[step.slot] = nextMounted;

      if (!nextMounted) {
        latest.delete(step.slot);
        writers[step.slot] = null;
        created.render(tree());

        return;
      }

      const first: Input =
        history.slots[step.slot]?.kind === "queries" ? 1 : (inputs[step.slot] ?? 1);

      const write = () => {
        if (step.writeBeforeSubscribe === "set") {
          setNext(first);
        } else if (step.writeBeforeSubscribe === "invalidate") {
          void client.invalidate(items.item(first));
        } else if (step.writeBeforeSubscribe === "remove then set") {
          client.remove(items.item(first));
        } else if (step.writeBeforeSubscribe === "clear") {
          client.clear();
        }
      };

      if (step.writeBeforeSubscribe === "none") {
        writers[step.slot] = null;
      } else if (step.writeBeforeSubscribe === "remove then set") {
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
        }
      }

      created.render(tree());
    };

    const toggleFetching = (step: ActionOf<"toggle fetching">) => {
      const fIndex = step.slot;
      const slot = fIndex === 0 ? 2 : 3;
      fetchingMounted[fIndex] = fetchingMounted[fIndex] !== true;
      const target: Input = fetchingScopes[fIndex] === 2 ? 2 : 1;

      const write = () => {
        if (step.writeBeforeSubscribe === "set") {
          setNext(target);
        } else if (step.writeBeforeSubscribe === "invalidate") {
          void client.invalidate(items.item(target));
        } else if (step.writeBeforeSubscribe === "clear") {
          client.clear();
        }
      };

      if (!fetchingMounted[fIndex]) {
        latestFetching.delete(slot);
      }

      fetchingWriters[fIndex] =
        step.writeBeforeSubscribe === "none" ? null : <Writer write={write} />;
      created.render(tree());
    };

    const toggleQueryAndFetching = () => {
      mounted[0] = mounted[0] !== true;
      writers[0] = null;

      if (!mounted[0]) {
        latest.delete(0);
      }

      fetchingMounted[0] = fetchingMounted[0] !== true;
      fetchingWriters[0] = null;

      if (!fetchingMounted[0]) {
        latestFetching.delete(2);
      }

      created.render(tree());
    };

    const mountInTransition = (step: ActionOf<"mount in a transition">) => {
      if (mounted[step.slot] === true || deferred !== undefined) {
        return;
      }

      mounted[step.slot] = true;
      writers[step.slot] = null;
      answerAtOnce = step.answers === "at once";

      startTransition(() => {
        created.render(tree());
      });
    };

    const switchEntry = (step: ActionOf<"switch">) => {
      const config = history.slots[step.slot];

      if (config?.kind !== "query") {
        return;
      }

      const next: Input = inputs[step.slot] === 1 ? 2 : 1;
      inputs[step.slot] = next;
      entries[step.slot] = entriesOf(step.slot);
      contents[step.slot] = elementOf(step.slot);
      events.push({ slot: step.slot, kind: "props", instance: 0, codes: [] });
      created.render(tree());
    };

    const switchFetching = (step: ActionOf<"switch fetching">) => {
      const fIndex = step.slot;

      if (fetchingScopes[fIndex] === step.scope) {
        return;
      }

      fetchingScopes[fIndex] = step.scope;
      fetchingContents[fIndex] = fetchingElementOf(fIndex);
      events.push({ slot: fIndex === 0 ? 2 : 3, kind: "props", instance: 0, codes: [] });
      created.render(tree());
    };

    const parentRenders = () => {
      epoch += 1;

      for (const slot of contents.keys()) {
        contents[slot] = elementOf(slot);

        if (mounted[slot] === true) {
          events.push({ slot, kind: "parent", instance: 0, codes: [] });
        }
      }

      for (const fIndex of [0, 1] as const) {
        fetchingContents[fIndex] = fetchingElementOf(fIndex);

        if (fetchingMounted[fIndex] === true) {
          events.push({ slot: fIndex === 0 ? 2 : 3, kind: "parent", instance: 0, codes: [] });
        }
      }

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

        case "toggle fetching": {
          toggleFetching(step);
          break;
        }

        case "toggle query and fetching": {
          toggleQueryAndFetching();
          break;
        }

        case "mount in a transition": {
          mountInTransition(step);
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

        case "switch fetching": {
          switchFetching(step);
          break;
        }

        case "parent renders": {
          parentRenders();
          break;
        }

        case "change staleTime": {
          staleTimes[step.slot] = step.staleTime;
          entries[step.slot] = entriesOf(step.slot);
          parentRenders();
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
          toCache(step);
        } else {
          toComponents(step);
        }

        await flushMicrotasks();
      });
      await settleReact();
      answerAtOnce = false;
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
  const restoreReact = isolateReact();

  try {
    await render(history, observe);
  } catch (error) {
    observe("crash", String(error));
  } finally {
    restoreReact();
    vi.useRealTimers();
  }
}

// Every law compares at the `step` checkpoint, after an action and React have settled, with the
// model's step at the same index. Shown compares each component's view while no Action runs, the
// `queries.onError` reports, the shape of each result, and that a component that mounts with data
// commits without its fallback; Held compares the views while an Action runs. Fetches compares the
// fetch count per entry and what `client.query` settled with. Renders walks each component's
// commits and rejects one with the same objects as its previous commit (the same boolean for
// `useIsFetching`) unless a fallback, a change of props, or a catch-up the model allows came between.
// Shared rejects a new object for a value equal to the one the same component committed before,
// except where the model's `unshared` allows it.
const SHOWN = "shown";
const HELD = "held";
const FETCHES = "fetches";
const RENDERS = "renders";
const SHARED = "shared";

interface ObservedView {
  readonly status: string;
  readonly error?: string;
  readonly results?: readonly ResultView[];
}

interface ObservedFetchingView {
  readonly status: string;
  readonly fetching?: boolean;
}

interface ObservedStep {
  readonly views: readonly ObservedView[];
  readonly fetchingViews: readonly ObservedFetchingView[];
  readonly asked: readonly number[];
  readonly errors: readonly ErrorReport[];
  readonly events: readonly RenderEvent[];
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

interface ComparedViews {
  readonly seen: unknown;
  readonly owed: unknown;
}

// A view that leaves the data open compares only "shown". A component shown again after clear()
// during an Action may show, for each entry, any data the entry held since then: the check owes the
// value it shows when that value is one of them, and the latest otherwise.
function comparedViews(view: View, seen: ObservedView | undefined): ComparedViews {
  if (view.status !== "shown") {
    return { seen, owed: view };
  }

  if ("sinceClear" in view) {
    const results = view.sinceClear.map((values, position) => {
      const shown = seen?.results?.[position];

      const data =
        values.find((value) => {
          return shown !== undefined && sameContent(value, shown.data);
        }) ?? values.at(-1);

      return { data, confirmed: data };
    });

    return { seen, owed: { status: "shown", results } };
  }

  return view.results === undefined
    ? { seen: { status: seen?.status }, owed: { status: "shown" } }
    : { seen, owed: view };
}

function compareStepViews(
  law: string,
  index: number,
  owed: Step,
  actualStep: ObservedStep | undefined
): Verdict | undefined {
  for (const [slot, view] of owed.views.entries()) {
    if (view === undefined) {
      continue;
    }

    const compared = comparedViews(view, actualStep?.views[slot]);

    const verdict = differs(
      "step",
      law,
      compared.seen,
      compared.owed,
      `query component ${slot} ${where(index)}`
    );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  for (const [fIndex, fView] of owed.fetchingViews.entries()) {
    const verdict = differs(
      "step",
      law,
      actualStep?.fetchingViews[fIndex],
      fView,
      `useIsFetching component ${fIndex} ${where(index)}`
    );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  return undefined;
}

function compareViews(law: string, during: boolean) {
  return (_: History, observations: readonly Observation[], expected: Expected): Verdict => {
    const crash = crashed(observations, law);

    if (crash !== undefined) {
      return crash;
    }

    const resultKeys = observations.find((observation) => {
      return observation.checkpoint === "result-keys";
    });

    if (resultKeys !== undefined && !during) {
      return violation("result-keys", "a result is not a plain { data, confirmed } object", law, {
        actual: resultKeys.value,
        expected: { keys: RESULT_KEYS, hasGetter: false },
      });
    }

    const actual = stepsOf(observations);

    for (const [index, owed] of expected.steps.entries()) {
      if (!during) {
        const errorVerdict = differs(
          "step",
          law,
          actual[index]?.errors,
          owed.errors,
          `queries.onError reports ${where(index)}`
        );

        if (errorVerdict !== undefined) {
          return errorVerdict;
        }
      }

      if (owed.action !== during) {
        continue;
      }

      const stepVerdict = compareStepViews(law, index, owed, actual[index]);

      if (stepVerdict !== undefined) {
        return stepVerdict;
      }
    }

    return pass;
  };
}

// A mount that writes its entry before it subscribes, or whose fn answers at once, may render
// without data, so "never shows a fallback when mounting with data" does not cover it.
function dataArrivesOnMount(step: Action | undefined, slot: number): boolean {
  if (step?.kind === "toggle") {
    return (
      step.slot === slot &&
      (step.writeBeforeSubscribe === "set" || step.writeBeforeSubscribe === "remove then set")
    );
  }

  return step?.kind === "mount in a transition" && step.slot === slot && step.answers === "at once";
}

function checkMount(
  history: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const crash = crashed(observations, SHOWN);

  if (crash !== undefined) {
    return crash;
  }

  const actual = stepsOf(observations);

  for (const [index, owed] of expected.steps.entries()) {
    const previous = index === 0 ? undefined : expected.steps[index - 1];
    const stepAction = index === 0 ? undefined : history.actions[index - 1];

    for (const [slot, view] of owed.views.entries()) {
      const mountedNow =
        view?.status === "shown" && (index === 0 || previous?.views[slot]?.status === "unmounted");

      if (!mountedNow || dataArrivesOnMount(stepAction, slot)) {
        continue;
      }

      const sawFallback =
        actual[index]?.events.some((event) => {
          return event.slot === slot && event.kind === "loading";
        }) === true;

      if (sawFallback) {
        return violation(
          "step",
          `query component ${slot} showed its fallback before committing data ${where(index)}`,
          SHOWN,
          { actual: "loading then shown", expected: "shown without loading" }
        );
      }
    }
  }

  return pass;
}

function checkShown(
  history: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const verdict = compareViews(SHOWN, false)(history, observations, expected);

  return verdict === pass ? checkMount(history, observations, expected) : verdict;
}

const checkHeld = compareViews(HELD, true);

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
      const slotId = CATCH_UP_SLOTS[slot];

      if (slotId === undefined) {
        return false;
      }

      const position = catchUp.indexOf(slotId);

      if (position === -1) {
        return false;
      }

      catchUp.splice(position, 1);

      return true;
    };

    for (const event of step.events) {
      const previous = last.get(event.slot);

      if (event.kind === "props" || event.kind === "parent") {
        if (previous !== undefined) {
          previous.props = true;
        }

        continue;
      }

      if (event.kind === "loading" || event.kind === "error" || event.kind === "reappear") {
        if (previous !== undefined) {
          previous.fallback = true;
        }

        continue;
      }

      const codes = event.codes.join(" ");

      if (
        previous?.instance === event.instance &&
        !previous.fallback &&
        !previous.props &&
        previous.codes === codes &&
        !takeCatchUp(event.slot)
      ) {
        return violation(
          "step",
          `component ${event.slot} rendered ${where(index)} with nothing changed`,
          RENDERS,
          {
            actual: { slot: event.slot, codes },
            expected: { slot: event.slot, codes: "a changed value" },
          }
        );
      }

      last.set(event.slot, { instance: event.instance, codes, fallback: false, props: false });
    }
  }

  return pass;
}

function valuesOf(view: ObservedView | undefined): string[] | undefined {
  return view?.status === "shown" && view.results !== undefined
    ? view.results.flatMap((result) => {
        return [JSON.stringify(result.data), JSON.stringify(result.confirmed)];
      })
    : undefined;
}

interface ShownValues {
  readonly instance: number;
  readonly values: readonly string[];
  readonly codes: readonly string[];
}

function checkShared(
  _: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const crash = crashed(observations, SHARED);

  if (crash !== undefined) {
    return crash;
  }

  const shown = new Map<number, ShownValues>();

  for (const [index, step] of stepsOf(observations).entries()) {
    const committed = new Map<number, RenderEvent>();

    for (const event of step.events) {
      if (event.slot >= 2 || event.kind === "parent") {
        continue;
      }

      if (event.kind === "render") {
        committed.set(event.slot, event);
      } else {
        shown.delete(event.slot);
        committed.delete(event.slot);
      }
    }

    for (const [slot, event] of committed) {
      const values = valuesOf(step.views[slot]);
      const previous = shown.get(slot);
      const allowed = expected.steps[index]?.unshared.includes(slot) === true;

      const changed =
        !allowed && previous?.instance === event.instance && values !== undefined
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
          `query component ${slot} shows ${where(index)} a new object for a value equal to the one it showed`,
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

function querySlot(overrides: Partial<QuerySlotConfig> = {}): QuerySlotConfig {
  return { kind: "query", input: 1, staleTime: "absent", mounted: true, ...overrides };
}

function fetchingSlot(overrides: Partial<FetchingSlotConfig> = {}): FetchingSlotConfig {
  return { scope: 1, mounted: true, ...overrides };
}

function answerAction(id: Input, result: "data" | "failure" | "undefined" = "data"): Action {
  return { kind: "answer", input: id, result };
}

const baseHistory: History = {
  clientStaleTime: "absent",
  definitionStaleTime: "absent",
  gcTime: 3000,
  refetchOnWindowFocus: "absent",
  refetchOnReconnect: "absent",
  seeds: [1, 2],
  slots: [querySlot(), querySlot({ input: 2, mounted: false })],
  fetchingSlots: [fetchingSlot({ scope: 1 }), fetchingSlot({ scope: "all", mounted: false })],
  actions: [],
};

const STATES = [
  "a component mounts with data at the first render",
  "an Error Boundary shows a failure",
  "a retry within a second throws again",
  "a failure a second old is fetched again",
  "a failure no component shows is invalidated",
  "a component waits for the fetch that runs after a recent failure",
  "a refetch fails with data",
  "invalidated data is fetched on mount",
  "an aborted fetch's answer is dropped",
  "focus or reconnect refetches",
  "stale on mount",
  "the staleTime of a shown component changes",
  "data a second old within its staleTime is not fetched on mount",
  "an Action holds a change",
  "a fetch starts during an Action",
  "a component mounts during an Action",
  "a component commits during an Action",
  "clear() during an Action",
  "a component shows again after clear() during an Action",
  "clear() and set in one turn reach a component during an Action",
  "clear() turns useIsFetching false during an Action",
  "clear() starts a fetch while useIsFetching shows true and an Action holds its change",
  "one turn starts and ends a fetch while an Action holds a change of useIsFetching",
  "one turn starts and ends a fetch without clear() while useIsFetching shows true during an Action",
  "useIsFetching stays passive without query observers",
  "an entry a component waits on is removed",
  "a shown entry is removed",
  "a component mounts a removed entry",
  "client.query reads a removed observed entry without fetching",
  "set writes a removed entry that a component shows",
  "an entry is collected",
  "a component shows an entry again before it is collected",
  "a component switches entries",
  "a component switches entries during an Action",
  "clear() and set end a client.query that waits on an entry a component shows",
  "remove ends a client.query that waits on an entry a component shows",
  "clear() empties the entry a component showed before it switched and suspended",
  "clear() reaches a component that waits in its fallback",
  "a fetching observer switches scopes",
  "useIsFetching switches scopes, then the next step starts and ends a fetch of its new scope in one turn",
  "the commit that unmounts useIsFetching changes what it observes",
  "a component mounts in a transition and fn answers at once",
  "useIsFetching switches scopes while an Action holds a change of its previous scope",
  "useIsFetching switches to a fetching scope while an Action holds a change of its previous scope",
  "two components mount at once",
  "two components mount at once during an Action",
  "a query and fetching observer mount together during an Action",
  "a fetch starts between a render and its mount during an Action",
  "the cache changes between a render and its mount",
  "a fetch ends between a render and its mount",
  "a fetch ends between a render and its mount during an Action",
  "an entry is removed between a render and its mount",
  "useQueries waits on its second entry",
  "useQueries throws while it waits on another entry",
  "set and invalidate coalesce in one turn during an Action",
  "invalidate and set coalesce in one turn during an Action",
  "reconnect refetches a cleared entry before set restores it",
  "reconnect refetches a failed entry after a second",
  "a component that suspended again wakes when an earlier fetch ends",
  "the parent renders while an Action holds a change of useQuery",
  "the parent renders while an Action holds a change of useIsFetching",
  "an Action ends after the cache returns to the value a component showed",
] as const;

const constructed = [
  {
    name: "a component mounts with data at the first render",
    enters: ["a component mounts with data at the first render"],
    build: (): History => {
      return { ...baseHistory, actions: [{ kind: "parent renders" }] };
    },
  },
  {
    name: "a failure within a second throws again on retry, then fetches after a second",
    enters: [
      "an Error Boundary shows a failure",
      "a retry within a second throws again",
      "a failure a second old is fetched again",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        actions: [
          answerAction(1, "failure"),
          { kind: "time", ms: 500 },
          { kind: "retry", slot: 0 },
          { kind: "time", ms: 500 },
          { kind: "retry", slot: 0 },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "a failure no component shows is invalidated and then fetched",
    enters: ["a failure no component shows is invalidated"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        actions: [
          answerAction(1, "failure"),
          { kind: "invalidate", scope: 1 },
          { kind: "retry", slot: 0 },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "client.query fetches an entry that failed within a second, and a component waits for that fetch",
    enters: ["a component waits for the fetch that runs after a recent failure"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        actions: [
          { kind: "client query", input: 1, mode: "plain" },
          answerAction(1, "failure"),
          { kind: "client query", input: 1, mode: "plain" },
          { kind: "toggle", slot: 0, writeBeforeSubscribe: "none" },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "a refetch fails with data and reports to queries.onError without re-rendering useQuery",
    enters: ["a refetch fails with data", "invalidated data is fetched on mount"],
    build: (): History => {
      return {
        ...baseHistory,
        definitionStaleTime: Infinity,
        slots: [querySlot(), querySlot({ mounted: false })],
        actions: [
          { kind: "invalidate", scope: 1 },
          answerAction(1, "failure"),
          { kind: "invalidate", scope: 1 },
          answerAction(1, "undefined"),
          { kind: "toggle", slot: 1, writeBeforeSubscribe: "none" },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "an aborted fetch's answer is dropped",
    enters: ["an aborted fetch's answer is dropped"],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [{ kind: "invalidate", scope: 1 }, { kind: "set", input: 1 }, answerAction(1)],
      };
    },
  },
  {
    name: "focus and reconnect after the data goes stale",
    enters: ["focus or reconnect refetches", "stale on mount"],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "time", ms: 1000 },
          { kind: "visibility", state: "visible" },
          answerAction(1),
          { kind: "time", ms: 1000 },
          { kind: "online" },
          answerAction(1),
          { kind: "time", ms: 500 },
          { kind: "toggle", slot: 1, writeBeforeSubscribe: "none" },
          answerAction(2),
        ],
      };
    },
  },
  {
    name: "a refetch during an Action holds data while useIsFetching turns true at once",
    enters: ["an Action holds a change", "a fetch starts during an Action"],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "action starts" },
          { kind: "server edits", input: 1, retitle: true },
          { kind: "invalidate", scope: 1 },
          answerAction(1),
          { kind: "invalidate", scope: 1 },
          { kind: "action ends" },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "a component mounts during an Action and commits with current data",
    enters: ["a component mounts during an Action", "a component commits during an Action"],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "action starts" },
          { kind: "server edits", input: 1, retitle: true },
          { kind: "set", input: 1 },
          { kind: "toggle", slot: 1, writeBeforeSubscribe: "none" },
          { kind: "invalidate", scope: 2 },
          answerAction(2),
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "clear() during an Action suspends useQuery and turns passive useIsFetching false at once",
    enters: [
      "clear() during an Action",
      "clear() turns useIsFetching false during an Action",
      "useIsFetching stays passive without query observers",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        fetchingSlots: [fetchingSlot({ scope: 1 }), fetchingSlot({ scope: "all" })],
        actions: [
          { kind: "action starts" },
          { kind: "client query", input: 1, mode: "plain" },
          { kind: "clear" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "clear() during an Action with a shown query component",
    enters: ["clear() during an Action"],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "action starts" },
          { kind: "clear" },
          answerAction(1),
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "clear() while an entry is shown, and remove before its fetch answers",
    enters: ["an entry a component waits on is removed"],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "clear" },
          { kind: "remove", input: 1 },
          answerAction(1),
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "a shown entry is removed and mounted by another component without fetching",
    enters: [
      "a shown entry is removed",
      "a component mounts a removed entry",
      "client.query reads a removed observed entry without fetching",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot(), querySlot({ input: 1, mounted: false })],
        actions: [
          { kind: "remove", input: 1 },
          { kind: "client query", input: 1, mode: "plain" },
          { kind: "toggle", slot: 1, writeBeforeSubscribe: "none" },
          { kind: "invalidate", scope: 1 },
          { kind: "time", ms: 2500 },
          { kind: "visibility", state: "visible" },
        ],
      };
    },
  },
  {
    name: "set writes a removed entry that a component shows, then invalidate, focus, and client.query fetch it",
    enters: [
      "a shown entry is removed",
      "set writes a removed entry that a component shows",
      "focus or reconnect refetches",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "remove", input: 1 },
          { kind: "set", input: 1 },
          { kind: "invalidate", scope: 1 },
          answerAction(1),
          { kind: "remove", input: 1 },
          { kind: "set", input: 1 },
          { kind: "time", ms: 1000 },
          { kind: "visibility", state: "visible" },
          answerAction(1),
          { kind: "remove", input: 1 },
          { kind: "set", input: 1 },
          { kind: "time", ms: 1000 },
          { kind: "client query", input: 1, mode: "plain" },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "useIsFetching does not block GC or cause refetches when no query component is mounted",
    enters: ["an entry is collected", "useIsFetching stays passive without query observers"],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        fetchingSlots: [fetchingSlot({ scope: 1 }), fetchingSlot({ scope: "all" })],
        actions: [
          { kind: "invalidate", scope: "all" },
          { kind: "time", ms: 2500 },
          { kind: "visibility", state: "visible" },
          { kind: "online" },
          { kind: "time", ms: 1000 },
        ],
      };
    },
  },
  {
    name: "a component shows an entry again before it is collected, then set reaches it later",
    enters: ["a component shows an entry again before it is collected"],
    build: (): History => {
      return {
        ...baseHistory,
        clientStaleTime: Infinity,
        actions: [
          { kind: "toggle", slot: 0, writeBeforeSubscribe: "none" },
          { kind: "time", ms: 1000 },
          { kind: "toggle", slot: 0, writeBeforeSubscribe: "none" },
          { kind: "time", ms: 2500 },
          { kind: "set", input: 1 },
        ],
      };
    },
  },
  {
    name: "a component switches entries outside and during an Action",
    enters: ["a component switches entries", "a component switches entries during an Action"],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "switch", slot: 0 },
          { kind: "action starts" },
          { kind: "switch", slot: 0 },
          { kind: "set", input: 1 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "useIsFetching switches scopes outside and during an Action",
    enters: ["a fetching observer switches scopes"],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "invalidate", scope: 1 },
          { kind: "switch fetching", slot: 0, scope: 2 },
          { kind: "switch fetching", slot: 0, scope: "definition" },
          { kind: "action starts" },
          { kind: "switch fetching", slot: 0, scope: "namespace" },
          { kind: "action ends" },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "useIsFetching switches to a scope that is not fetching, then client.query starts and ends a fetch there",
    enters: [
      "a fetching observer switches scopes",
      "useIsFetching switches scopes, then the next step starts and ends a fetch of its new scope in one turn",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        slots: [querySlot({ mounted: false }), querySlot({ kind: "queries", mounted: false })],
        fetchingSlots: [
          fetchingSlot({ scope: "definition" }),
          fetchingSlot({ scope: 1, mounted: false }),
        ],
        actions: [
          { kind: "switch fetching", slot: 0, scope: 1 },
          { kind: "client query", input: 1, mode: "clear and set while it waits" },
        ],
      };
    },
  },
  {
    name: "clear() empties an entry that a component shows since it mounted in a transition",
    enters: ["a component mounts in a transition and fn answers at once"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        fetchingSlots: [fetchingSlot({ mounted: false }), fetchingSlot({ mounted: false })],
        actions: [
          { kind: "mount in a transition", slot: 0, answers: "at once" },
          { kind: "clear" },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "the parent renders during an Action after a component mounted in a transition",
    enters: [
      "a component mounts in a transition and fn answers at once",
      "the parent renders while an Action holds a change of useQuery",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        fetchingSlots: [fetchingSlot({ mounted: false }), fetchingSlot({ mounted: false })],
        actions: [
          { kind: "mount in a transition", slot: 0, answers: "at once" },
          { kind: "action starts" },
          { kind: "set", input: 1 },
          { kind: "parent renders" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a layout effect invalidates the entry useIsFetching observes in the commit that unmounts it",
    enters: ["the commit that unmounts useIsFetching changes what it observes"],
    build: (): History => {
      return {
        ...baseHistory,
        fetchingSlots: [fetchingSlot({ scope: 1 }), fetchingSlot({ scope: 1 })],
        actions: [
          { kind: "toggle fetching", slot: 0, writeBeforeSubscribe: "invalidate" },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "two query components mount at once outside and during an Action",
    enters: ["two components mount at once", "two components mount at once during an Action"],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ mounted: false }), querySlot({ mounted: false })],
        actions: [
          { kind: "time", ms: 2500 },
          { kind: "toggle both" },
          answerAction(1),
          { kind: "toggle both" },
          { kind: "time", ms: 2500 },
          { kind: "action starts" },
          { kind: "toggle both" },
          answerAction(1),
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a stale query and useIsFetching mount together during an Action",
    enters: [
      "a query and fetching observer mount together during an Action",
      "a fetch starts between a render and its mount during an Action",
      "stale on mount",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        fetchingSlots: [
          fetchingSlot({ scope: 1, mounted: false }),
          fetchingSlot({ scope: "all", mounted: false }),
        ],
        actions: [
          { kind: "time", ms: 2500 },
          { kind: "action starts" },
          { kind: "toggle query and fetching" },
          { kind: "action ends" },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "a fetch ends between a render and its mount of useIsFetching",
    enters: [
      "the cache changes between a render and its mount",
      "a fetch ends between a render and its mount",
      "a fetch ends between a render and its mount during an Action",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        fetchingSlots: [
          fetchingSlot({ scope: 1, mounted: false }),
          fetchingSlot({ scope: 1, mounted: false }),
        ],
        actions: [
          { kind: "invalidate", scope: 1 },
          { kind: "toggle fetching", slot: 0, writeBeforeSubscribe: "set" },
          { kind: "action starts" },
          { kind: "invalidate", scope: 1 },
          { kind: "toggle fetching", slot: 1, writeBeforeSubscribe: "set" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "an entry is removed between a render and its mount, then revived",
    enters: ["an entry is removed between a render and its mount"],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        actions: [
          { kind: "toggle", slot: 0, writeBeforeSubscribe: "remove then set" },
          { kind: "set", input: 1 },
        ],
      };
    },
  },
  {
    name: "a query clears between a render and its mount during an Action",
    enters: ["the cache changes between a render and its mount", "clear() during an Action"],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        actions: [
          { kind: "action starts" },
          { kind: "toggle", slot: 0, writeBeforeSubscribe: "clear" },
          answerAction(1),
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a query clears between a render and its mount during an Action, and its fetch returns new data",
    enters: [
      "the cache changes between a render and its mount",
      "clear() during an Action",
      "a component shows again after clear() during an Action",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        actions: [
          { kind: "action starts" },
          { kind: "server edits", input: 1, retitle: true },
          { kind: "toggle", slot: 0, writeBeforeSubscribe: "clear" },
          answerAction(1),
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "clear() and set in one turn during an Action, after a query cleared between a render and its mount",
    enters: [
      "the cache changes between a render and its mount",
      "clear() during an Action",
      "a component shows again after clear() during an Action",
      "clear() and set in one turn reach a component during an Action",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        actions: [
          { kind: "action starts" },
          { kind: "server edits", input: 1, retitle: true },
          { kind: "toggle", slot: 0, writeBeforeSubscribe: "clear" },
          answerAction(1),
          { kind: "burst", input: 1, pattern: "clear, online, then set" },
          { kind: "set", input: 1 },
          { kind: "parent renders" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "the parent renders after clear() and a refetch with other data during an Action",
    enters: ["clear() during an Action", "a component shows again after clear() during an Action"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [1],
        actions: [
          { kind: "action starts" },
          { kind: "clear" },
          answerAction(1),
          { kind: "invalidate", scope: 1 },
          { kind: "server edits", input: 1, retitle: true },
          answerAction(1),
          { kind: "parent renders" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "clear() and set in one turn reach a component that waits in its fallback during an Action",
    enters: [
      "clear() during an Action",
      "clear() reaches a component that waits in its fallback",
      "clear() and set in one turn reach a component during an Action",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "action starts" },
          { kind: "clear" },
          { kind: "burst", input: 1, pattern: "clear, online, then set" },
          { kind: "set", input: 1 },
          { kind: "parent renders" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "clear() during an Action reaches a useQueries component that waits in its fallback with data for one entry",
    enters: [
      "clear() during an Action",
      "clear() reaches a component that waits in its fallback",
      "a component shows again after clear() during an Action",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ kind: "queries" }), querySlot({ input: 2, mounted: false })],
        actions: [
          { kind: "clear" },
          answerAction(1),
          { kind: "action starts" },
          { kind: "server edits", input: 1, retitle: true },
          { kind: "clear" },
          answerAction(2),
          answerAction(1),
          answerAction(2),
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "clear() and set in one turn during an Action, after a component showed again after clear()",
    enters: [
      "clear() during an Action",
      "a component shows again after clear() during an Action",
      "clear() and set in one turn reach a component during an Action",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        actions: [
          { kind: "action starts" },
          answerAction(1),
          { kind: "clear" },
          answerAction(1),
          { kind: "burst", input: 1, pattern: "clear, online, then set" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a component switches entries after clear() reached it in its fallback, while another component waits",
    enters: [
      "the cache changes between a render and its mount",
      "clear() reaches a component that waits in its fallback",
      "a component switches entries",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        slots: [querySlot({ mounted: false }), querySlot({ mounted: false })],
        fetchingSlots: [
          fetchingSlot({ scope: 1, mounted: false }),
          fetchingSlot({ scope: 1, mounted: false }),
        ],
        actions: [
          { kind: "toggle", slot: 1, writeBeforeSubscribe: "remove then set" },
          { kind: "toggle", slot: 0, writeBeforeSubscribe: "clear" },
          { kind: "client query", input: 2, mode: "clear then set" },
          { kind: "switch", slot: 1 },
        ],
      };
    },
  },
  {
    name: "useQueries waits on its second entry and throws while waiting on another entry",
    enters: [
      "useQueries waits on its second entry",
      "useQueries throws while it waits on another entry",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [1],
        slots: [querySlot({ kind: "queries" }), querySlot({ input: 2, mounted: false })],
        actions: [answerAction(2), { kind: "clear" }, answerAction(2, "failure")],
      };
    },
  },
  {
    name: "bursts coalesce in one synchronous turn during an Action",
    enters: [
      "set and invalidate coalesce in one turn during an Action",
      "invalidate and set coalesce in one turn during an Action",
      "reconnect refetches a cleared entry before set restores it",
      "reconnect refetches a failed entry after a second",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "action starts" },
          { kind: "burst", input: 1, pattern: "set then invalidate" },
          { kind: "burst", input: 1, pattern: "invalidate then set" },
          { kind: "burst", input: 1, pattern: "clear, online, then set" },
          { kind: "burst", input: 1, pattern: "clear, fail, wait, online, then set" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "clear() aborts the fetch that a switched component's fallback waits on",
    enters: ["clear() empties the entry a component showed before it switched and suspended"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [2],
        slots: [querySlot({ input: 2 }), querySlot({ input: 2, mounted: false })],
        actions: [
          { kind: "switch", slot: 0 },
          { kind: "burst", input: 1, pattern: "clear, fail, wait, online, then set" },
        ],
      };
    },
  },
  {
    name: "useIsFetching switches scopes while an Action holds a change of its previous scope",
    enters: ["useIsFetching switches scopes while an Action holds a change of its previous scope"],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ mounted: false }), querySlot({ kind: "queries" })],
        fetchingSlots: [fetchingSlot({ scope: 1, mounted: false }), fetchingSlot({ scope: 1 })],
        actions: [
          { kind: "action starts" },
          { kind: "invalidate", scope: 1 },
          answerAction(1),
          { kind: "switch fetching", slot: 1, scope: 2 },
          { kind: "invalidate", scope: 2 },
          { kind: "client query", input: 1, mode: "clear then set" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "useIsFetching switches to a fetching scope while an Action holds a change of its previous scope",
    enters: [
      "useIsFetching switches to a fetching scope while an Action holds a change of its previous scope",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ mounted: false }), querySlot({ kind: "queries" })],
        fetchingSlots: [fetchingSlot({ scope: 1, mounted: false }), fetchingSlot({ scope: 1 })],
        actions: [
          { kind: "invalidate", scope: 2 },
          { kind: "action starts" },
          { kind: "invalidate", scope: 1 },
          answerAction(1),
          { kind: "switch fetching", slot: 1, scope: 2 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "clear() starts a fetch while useIsFetching shows true and an Action holds its change",
    enters: [
      "clear() starts a fetch while useIsFetching shows true and an Action holds its change",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ mounted: false }), querySlot({ kind: "queries" })],
        fetchingSlots: [
          fetchingSlot({ scope: 1, mounted: false }),
          fetchingSlot({ scope: 1, mounted: false }),
        ],
        actions: [
          { kind: "action starts" },
          { kind: "invalidate", scope: 1 },
          { kind: "toggle fetching", slot: 0, writeBeforeSubscribe: "set" },
          { kind: "clear" },
        ],
      };
    },
  },
  {
    name: "one turn starts and ends a fetch while an Action holds the change useIsFetching saw at mount",
    enters: ["one turn starts and ends a fetch while an Action holds a change of useIsFetching"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        slots: [querySlot({ mounted: false }), querySlot({ kind: "queries" })],
        fetchingSlots: [
          fetchingSlot({ scope: 1, mounted: false }),
          fetchingSlot({ scope: 1, mounted: false }),
        ],
        actions: [
          { kind: "action starts" },
          { kind: "toggle fetching", slot: 0, writeBeforeSubscribe: "set" },
          { kind: "client query", input: 1, mode: "clear and set while it waits" },
        ],
      };
    },
  },
  {
    name: "one turn starts and ends a fetch without clear() while an Action holds useIsFetching true",
    enters: [
      "one turn starts and ends a fetch without clear() while useIsFetching shows true during an Action",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [1],
        slots: [querySlot({ input: 1 }), querySlot({ input: 2, mounted: false })],
        fetchingSlots: [fetchingSlot({ scope: 1 }), fetchingSlot({ scope: 2, mounted: false })],
        actions: [
          { kind: "action starts" },
          { kind: "invalidate", scope: 1 },
          answerAction(1),
          { kind: "burst", input: 1, pattern: "invalidate then set" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a second fetch starts in a scope that already turned urgent true while an Action holds a change",
    enters: ["a fetch starts during an Action"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [1, 2],
        slots: [querySlot({ input: 1 }), querySlot({ input: 2 })],
        fetchingSlots: [
          fetchingSlot({ scope: "definition" }),
          fetchingSlot({ scope: 2, mounted: false }),
        ],
        actions: [
          { kind: "action starts" },
          { kind: "invalidate", scope: 1 },
          answerAction(1),
          { kind: "invalidate", scope: 1 },
          { kind: "invalidate", scope: 2 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "client.query with clear then set, and clear, fail, then remove",
    enters: [],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "client query", input: 1, mode: "clear then set" },
          { kind: "client query", input: 2, mode: "clear, fail, then remove" },
        ],
      };
    },
  },
  {
    name: "clear() and remove in one turn end a client.query that waits on an entry a component shows",
    enters: ["remove ends a client.query that waits on an entry a component shows"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [1],
        actions: [{ kind: "client query", input: 1, mode: "clear and remove while it waits" }],
      };
    },
  },
  {
    name: "clear() and set in one turn end a client.query that waits on an entry a component shows",
    enters: ["clear() and set end a client.query that waits on an entry a component shows"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [1],
        actions: [{ kind: "client query", input: 1, mode: "clear and set while it waits" }],
      };
    },
  },
  {
    name: "a useQueries component that renders again while it waits wakes when its first fetch ends",
    enters: ["a component that suspended again wakes when an earlier fetch ends"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [1],
        slots: [querySlot({ mounted: false }), querySlot({ kind: "queries" })],
        fetchingSlots: [fetchingSlot({ mounted: false }), fetchingSlot({ mounted: false })],
        actions: [
          { kind: "remove", input: 1 },
          { kind: "toggle query and fetching" },
          { kind: "remove", input: 2 },
          { kind: "set", input: 1 },
        ],
      };
    },
  },
  {
    name: "the parent renders while an Action holds changes of useQuery and of the scope useIsFetching switched to",
    enters: [
      "the parent renders while an Action holds a change of useQuery",
      "the parent renders while an Action holds a change of useIsFetching",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        fetchingSlots: [fetchingSlot({ scope: 2 }), fetchingSlot({ scope: "all", mounted: false })],
        actions: [
          { kind: "switch", slot: 0 },
          { kind: "action starts" },
          { kind: "set", input: 2 },
          { kind: "client query", input: 1, mode: "plain" },
          { kind: "switch fetching", slot: 0, scope: "definition" },
          answerAction(1),
          { kind: "parent renders" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "the parent renders a useQueries component while an Action holds a change of its second entry",
    enters: ["the parent renders while an Action holds a change of useQuery"],
    build: (): History => {
      return {
        ...baseHistory,
        slots: [querySlot({ kind: "queries" }), querySlot({ mounted: false })],
        actions: [
          { kind: "set", input: 1 },
          { kind: "action starts" },
          { kind: "set", input: 2 },
          { kind: "parent renders" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "a useQueries component mounts while the entry it waits on is removed and set",
    enters: ["the cache changes between a render and its mount"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [2],
        slots: [querySlot({ kind: "queries", mounted: false }), querySlot({ mounted: false })],
        actions: [{ kind: "toggle", slot: 0, writeBeforeSubscribe: "remove then set" }],
      };
    },
  },
  {
    name: "a useQuery component mounts while its entry is invalidated, and the refetch returns equal data",
    enters: [
      "the cache changes between a render and its mount",
      "invalidated data is fetched on mount",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [1],
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        actions: [{ kind: "toggle", slot: 0, writeBeforeSubscribe: "invalidate" }, answerAction(1)],
      };
    },
  },
  {
    name: "a useQuery component with staleTime Infinity mounts, gets focus, and reconnects on data a second old",
    enters: ["data a second old within its staleTime is not fetched on mount"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [1],
        slots: [
          querySlot({ staleTime: Infinity, mounted: false }),
          querySlot({ input: 2, mounted: false }),
        ],
        actions: [
          { kind: "time", ms: 1000 },
          { kind: "toggle", slot: 0, writeBeforeSubscribe: "none" },
          { kind: "visibility", state: "visible" },
          { kind: "online" },
          { kind: "server edits", input: 1, retitle: true },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "a component switches entries during an Action, then clear() and a later set reach it",
    enters: [
      "a component switches entries during an Action",
      "a component shows again after clear() during an Action",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        actions: [
          { kind: "action starts" },
          { kind: "switch", slot: 0 },
          { kind: "clear" },
          { kind: "set", input: 2 },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "the parent changes the staleTime of a component to Infinity before a focus, then to 0 before a reconnect",
    enters: ["the staleTime of a shown component changes", "focus or reconnect refetches"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [1],
        actions: [
          { kind: "time", ms: 1000 },
          { kind: "change staleTime", slot: 0, staleTime: Infinity },
          { kind: "visibility", state: "visible" },
          { kind: "change staleTime", slot: 0, staleTime: 0 },
          { kind: "online" },
          { kind: "server edits", input: 1, retitle: true },
          answerAction(1),
        ],
      };
    },
  },
  {
    name: "a write reaches a component as it mounts, then clear() and a later set reach it during an Action",
    enters: [
      "the cache changes between a render and its mount",
      "a component shows again after clear() during an Action",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        slots: [querySlot({ mounted: false }), querySlot({ input: 2, mounted: false })],
        actions: [
          { kind: "toggle", slot: 0, writeBeforeSubscribe: "remove then set" },
          { kind: "action starts" },
          { kind: "clear" },
          { kind: "set", input: 1 },
        ],
      };
    },
  },
  {
    name: "useIsFetching switches scopes during an Action while a component starts a fetch of the previous scope",
    enters: ["a fetching observer switches scopes"],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [],
        slots: [querySlot({ mounted: false }), querySlot({ kind: "queries" })],
        fetchingSlots: [fetchingSlot({ scope: 2 }), fetchingSlot({ scope: 1, mounted: false })],
        actions: [
          { kind: "remove", input: 2 },
          { kind: "action starts" },
          { kind: "switch fetching", slot: 0, scope: 1 },
        ],
      };
    },
  },
  {
    name: "an Action holds a set value and ends on a refetch equal to the value before it",
    enters: [
      "an Action holds a change",
      "an Action ends after the cache returns to the value a component showed",
    ],
    build: (): History => {
      return {
        ...baseHistory,
        seeds: [1],
        actions: [
          { kind: "action starts" },
          { kind: "set", input: 1 },
          { kind: "invalidate", scope: 1 },
          answerAction(1),
          { kind: "action ends" },
        ],
      };
    },
  },
] as const;

function historiesFor() {
  return {
    arbitrary: randomHistories.filter((history) => {
      return !evaluate(history).blocked;
    }),
    states: STATES,
    runs: 60,
    fixedSeeds: [20_261_211],
    constructed,
  };
}

function corruptStep(
  trace: readonly Observation[],
  stepIndex: number,
  edit: (value: ObservedStep) => ObservedStep
): Observation[] {
  let seen = 0;

  return trace.map((observation) => {
    if (observation.checkpoint !== "step" || !isObservedStep(observation.value)) {
      return observation;
    }

    const current = seen;
    seen += 1;

    return current === stepIndex ? { ...observation, value: edit(observation.value) } : observation;
  });
}

oracleProperty({
  id: "delivery/shown",
  law: {
    statement:
      "For every history, once no Action runs, each useQuery/useQueries component shows { data, confirmed } as a plain object with no getters and no extra properties, shows its fallback while an entry has no data, shows its Error Boundary with the original error when an entry has no data while no fetch runs and failed less than a second ago without being invalidated since, and never shows a fallback when mounting with data; each useIsFetching component shows whether any entry in its scope is fetching; and queries.onError receives every fetch failure with hasData.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-17: useQuery suspends without data and throws a failure only without data, so data is never undefined and a failed refetch keeps the screen. For one second after a failure, a render throws the same error and does not fetch, because a fetch on each render would repeat without end. The result has no error property, because a failed refetch would then render components that do not read it.",
    limits: "No optimistic updates or mutations; one namespace with two entries.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: checkShown,
  calibrations: [
    {
      name: "query component shows wrong data",
      law: SHOWN,
      history: {
        constructed:
          "a refetch fails with data and reports to queries.onError without re-rendering useQuery",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 0, (value) => {
          return {
            ...value,
            views: [
              {
                status: "shown",
                results: [
                  {
                    data: { id: 1, title: "wrong", rev: 99 },
                    confirmed: { id: 1, title: "wrong", rev: 99 },
                  },
                ],
              },
              ...value.views.slice(1),
            ],
          };
        });
      },
    },
    {
      name: "useIsFetching shows wrong boolean",
      law: SHOWN,
      history: { constructed: "useIsFetching switches scopes outside and during an Action" },
      corrupt: (trace) => {
        return corruptStep(trace, 1, (value) => {
          return {
            ...value,
            fetchingViews: [{ status: "shown", fetching: false }, ...value.fetchingViews.slice(1)],
          };
        });
      },
    },
    {
      name: "queries.onError misses a refetch failure",
      law: SHOWN,
      history: {
        constructed:
          "a refetch fails with data and reports to queries.onError without re-rendering useQuery",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 2, (value) => {
          return { ...value, errors: [] };
        });
      },
    },
    {
      name: "useQuery result exposes a getter",
      law: SHOWN,
      history: {
        constructed:
          "a refetch fails with data and reports to queries.onError without re-rendering useQuery",
      },
      corrupt: (trace) => {
        return [
          ...trace,
          { checkpoint: "result-keys", value: { keys: RESULT_KEYS, hasGetter: true } },
        ];
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-query.ts#useQuery",
    "src/react/use-queries.ts#useQueries",
    "src/react/use-is-fetching.ts#useIsFetching",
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
      "For every history, while an Action runs, a useQuery/useQueries component keeps showing the { data, confirmed } it showed when the Action started (or first committed during it) and suspends at once on clear(); a useIsFetching component reflects false -> true (including a fetch started between render and mount) and clear() at once, while holding normal true -> false until the Action ends.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-14: cache changes are delivered in a transition, so React holds them while an Action runs and replaces a prediction with the new data in one render. clear() is delivered outside a transition, because an Action would otherwise keep the data of the logged-out user on the screen. The start of a fetch is also delivered outside, so useIsFetching shows it at once.",
    limits:
      "One Action at a time; during an Action, a component shown again after a clear() that left its entries empty at the end of its turn is checked, until the next clear(), only to show data they held since that clear(), and the latest data when its parent renders, and one that switches entries only to show data; both are checked in full once the Action ends.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: checkHeld,
  calibrations: [
    {
      name: "new data leaks into useQuery during an Action",
      law: HELD,
      history: {
        constructed: "a refetch during an Action holds data while useIsFetching turns true at once",
      },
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
                    confirmed: { id: 1, title: "a+", rev: 2 },
                  },
                ],
              },
              ...value.views.slice(1),
            ],
          };
        });
      },
    },
    {
      name: "a component shown again after clear() during an Action shows data from before the clear()",
      law: HELD,
      history: {
        constructed:
          "a query clears between a render and its mount during an Action, and its fetch returns new data",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 4, (value) => {
          return {
            ...value,
            views: [
              {
                status: "shown",
                results: [
                  { data: { id: 1, title: "a", rev: 1 }, confirmed: { id: 1, title: "a", rev: 1 } },
                ],
              },
              ...value.views.slice(1),
            ],
          };
        });
      },
    },
    {
      name: "a component that clear() and set in one turn reached during an Action shows a later write the Action holds",
      law: HELD,
      history: {
        constructed:
          "clear() and set in one turn during an Action, after a query cleared between a render and its mount",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 7, (value) => {
          return {
            ...value,
            views: [
              {
                status: "shown",
                results: [
                  {
                    data: { id: 1, title: "set 2", rev: 102 },
                    confirmed: { id: 1, title: "set 2", rev: 102 },
                  },
                ],
              },
              ...value.views.slice(1),
            ],
          };
        });
      },
    },
    {
      name: "useIsFetching stays false when a fetch starts during an Action",
      law: HELD,
      history: {
        constructed: "a refetch during an Action holds data while useIsFetching turns true at once",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 3, (value) => {
          return {
            ...value,
            fetchingViews: [{ status: "shown", fetching: false }, ...value.fetchingViews.slice(1)],
          };
        });
      },
    },
    {
      name: "a render of the parent during an Action shows the change the Action holds",
      law: HELD,
      history: {
        constructed:
          "the parent renders while an Action holds changes of useQuery and of the scope useIsFetching switched to",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 7, (value) => {
          return {
            ...value,
            views: [
              {
                status: "shown",
                results: [
                  {
                    data: { id: 2, title: "set 1", rev: 101 },
                    confirmed: { id: 2, title: "set 1", rev: 101 },
                  },
                ],
              },
              ...value.views.slice(1),
            ],
          };
        });
      },
    },
    {
      name: "after clear() during an Action, a render of the parent shows the data from before the latest",
      law: HELD,
      history: {
        constructed:
          "the parent renders after clear() and a refetch with other data during an Action",
      },
      corrupt: (trace) => {
        const [before] = stepsOf(trace).slice(6);

        return corruptStep(trace, 7, (value) => {
          return { ...value, views: before?.views ?? value.views };
        });
      },
    },
    {
      name: "a render of the parent during an Action shows the fetch end the Action holds",
      law: HELD,
      history: {
        constructed:
          "the parent renders while an Action holds changes of useQuery and of the scope useIsFetching switched to",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 7, (value) => {
          return {
            ...value,
            fetchingViews: [{ status: "shown", fetching: false }, ...value.fetchingViews.slice(1)],
          };
        });
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-query.ts#useQuery",
    "src/react/use-queries.ts#useQueries",
    "src/react/use-is-fetching.ts#useIsFetching",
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
      "For every history, fn is asked for an entry exactly when a useQuery/useQueries component renders it without data while no fetch runs and its failure, if any, is a second old or was invalidated; when a useQuery/useQueries component first commits and the entry is invalidated or older than its staleTime (at least a second); when invalidate finds it observed by a query component or fetching; when focus or reconnect finds it observed by a query component, stale, and not fetching; when client.query reads a non-removed entry that is empty, stale, or invalidated; and never because of useIsFetching or for a removed entry. client.query resolves with the cached data when it needs no fetch and otherwise with the result of the fetch it waits on, or with the value that set writes while it waits; it rejects when that fetch fails or when clear() ends it.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-04: fresh data is returned without a fetch, and otherwise the running or a new fetch answers. A component does not refetch for a second after a result, because React renders a suspended mount from the start and the library cannot tell it from a new mount. Removed data is not refetched, because the server would answer 404.",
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
    {
      name: "invalidate does not refetch an entry that set wrote after remove",
      law: FETCHES,
      history: {
        constructed:
          "set writes a removed entry that a component shows, then invalidate, focus, and client.query fetch it",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 3, (value) => {
          return { ...value, asked: [0, 0] };
        });
      },
    },
    {
      name: "client.query resolves after clear() ends the fetch it waits on",
      law: FETCHES,
      history: {
        constructed:
          "clear() and set in one turn end a client.query that waits on an entry a component shows",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 1, (value) => {
          return {
            ...value,
            queryOutcome: { kind: "data", data: { id: 1, title: "set 1", rev: 101 } },
          };
        });
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-query.ts#useQuery",
    "src/react/use-queries.ts#useQueries",
    "src/react/use-is-fetching.ts#useIsFetching",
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
      "For every history, a useQuery/useQueries component commits a new render only when data or confirmed changes by Object.is, when it shows again after its fallback, when its props change, or on a catch-up (entry switch, clear() of the entry it showed before switching while it waits in its fallback, recovery from clear() or render-to-mount removal, or Action end after a held change); it never renders on fetch start, equal-data refetch, failed refetch with data, or remove. A useIsFetching component commits a new render only when its boolean changes, its props change, or on Action end after a held change.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-16: a refetch that returns equal data notifies nobody, and useIsFetching alone reports whether a fetch runs. A component that reads only data does not render when a fetch starts, ends, or fails.",
    limits:
      "Renders are observed through commits, so a render React discards without committing is not observed.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: checkRenders,
  calibrations: [
    {
      name: "a component repeats a render with unchanged values",
      law: RENDERS,
      history: {
        constructed: "a refetch during an Action holds data while useIsFetching turns true at once",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 0, (value) => {
          const first = value.events.find((event) => {
            return event.kind === "render";
          });

          return first === undefined ? value : { ...value, events: [...value.events, first] };
        });
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-query.ts#useQuery",
    "src/react/use-queries.ts#useQueries",
    "src/react/use-is-fetching.ts#useIsFetching",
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
      "For every history, a useQuery/useQueries component that shows a value equal to the one it showed before, with no fallback, change of entry, or remount between, shows the same object (Object.is).",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-04: structural sharing is always on, for set as for a refetch.",
    limits:
      "Only whole entry values are compared here; nested structural sharing is checked in tests/core/utils.oracle.test.ts. When an Action ends after the cache held a different value for the component's entry, the component may show an equal value as a new object: structural sharing compares a refetch with the cache's previous value, not with what the component shows.",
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
      history: { constructed: "a component mounts during an Action and commits with current data" },
      corrupt: (trace) => {
        const steps = stepsOf(trace);

        const prior = steps
          .flatMap((step) => {
            return step.events;
          })
          .find((event) => {
            return event.kind === "render" && event.slot === 1;
          });

        return corruptStep(trace, 6, (value) => {
          return prior === undefined
            ? value
            : { ...value, events: [...value.events, { ...prior, codes: ["#99", "#99"] }] };
        });
      },
    },
  ],
  owns: [
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-query.ts#useQuery",
    "src/react/use-queries.ts#useQueries",
    "src/react/use-is-fetching.ts#useIsFetching",
    "src/react/query-provider.tsx#QueryProvider",
    "src/core/query-client.ts#createQueryClient",
    "src/core/query.ts#isStaleByTime",
    "src/core/query.ts#getSnapshot",
    "src/core/query.ts#isRemoved",
    "src/core/focus.ts#mount",
    "src/core/notify.ts#createNotifier",
  ],
});

// The fetching scopes law has its own model: the set of fetching entries across two namespaces,
// `alpha` with two definitions and `beta` with one, seen by five `useIsFetching` components with an
// entry, a definition, a namespace, no scope, and a scope that switches. A scope matches an entry
// by namespace, definition, and input. During an Action each component shows its value
// from when the Action started, replaced at once when a fetch starts or clear() runs. The driver
// fetches with `client.query`, so no `useQuery` holds an entry, and renders `useIsFetching` with
// `renderToString` while a fetch runs to check the server's `false`.
type ScopeTarget = "alpha.a.1" | "alpha.a.2" | "alpha.b.1" | "beta.a.1";

type DynamicScopeName =
  | "alpha.a.1"
  | "alpha.a.2"
  | "alpha.a"
  | "alpha.b"
  | "alpha"
  | "beta"
  | "all";

type ScopeAction =
  | { readonly kind: "start"; readonly target: ScopeTarget }
  | { readonly kind: "finish"; readonly target: ScopeTarget; readonly outcome: "data" | "failure" }
  | { readonly kind: "set"; readonly target: ScopeTarget }
  | { readonly kind: "remove"; readonly target: ScopeTarget }
  | { readonly kind: "clear" }
  | { readonly kind: "switch"; readonly scope: DynamicScopeName }
  | { readonly kind: "action starts" }
  | { readonly kind: "action ends" };

type BeforeSubscribe =
  | { readonly kind: "nothing" }
  | { readonly kind: "start" | "set" | "remove"; readonly target: ScopeTarget }
  | { readonly kind: "clear" };

interface ScopeMount {
  readonly hydrates: boolean;
  readonly startedBeforeRender: readonly ScopeTarget[];
  readonly beforeSubscribe: BeforeSubscribe;
}

interface ScopeHistory {
  readonly mount: ScopeMount;
  readonly initialDynamic: DynamicScopeName;
  readonly actions: readonly ScopeAction[];
}

const SCOPE_TARGETS: readonly ScopeTarget[] = ["alpha.a.1", "alpha.a.2", "alpha.b.1", "beta.a.1"];

const scopeTargetArb = fc.constantFrom<ScopeTarget>(...SCOPE_TARGETS);

const dynamicScopeArb = fc.constantFrom<DynamicScopeName>(
  "alpha.a.1",
  "alpha.a.2",
  "alpha.a",
  "alpha.b",
  "alpha",
  "beta",
  "all"
);

const scopeActionArb: fc.Arbitrary<ScopeAction> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ kind: fc.constant("start" as const), target: scopeTargetArb }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("finish" as const),
      target: scopeTargetArb,
      outcome: fc.constantFrom("data" as const, "failure" as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant("set" as const), target: scopeTargetArb }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant("remove" as const), target: scopeTargetArb }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("clear" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant("switch" as const), scope: dynamicScopeArb }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("action starts" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("action ends" as const) }) }
);

const scopeHistoriesArb: fc.Arbitrary<ScopeHistory> = fc.record({
  mount: fc.record({
    hydrates: fc.boolean(),
    startedBeforeRender: fc.uniqueArray(scopeTargetArb, { maxLength: 2 }),
    beforeSubscribe: fc.oneof(
      fc.record({ kind: fc.constant("nothing" as const) }),
      {
        weight: 3,
        arbitrary: fc.record({
          kind: fc.constantFrom("start" as const, "set" as const, "remove" as const),
          target: scopeTargetArb,
        }),
      },
      fc.record({ kind: fc.constant("clear" as const) })
    ),
  }),
  initialDynamic: dynamicScopeArb,
  actions: fc.array(scopeActionArb, { minLength: 1, maxLength: 12 }),
});

function targetMatchesScope(scope: DynamicScopeName, target: ScopeTarget): boolean {
  switch (scope) {
    case "alpha.a.1": {
      return target === "alpha.a.1";
    }

    case "alpha.a.2": {
      return target === "alpha.a.2";
    }

    case "alpha.a": {
      return target === "alpha.a.1" || target === "alpha.a.2";
    }

    case "alpha.b": {
      return target === "alpha.b.1";
    }

    case "alpha": {
      return target === "alpha.a.1" || target === "alpha.a.2" || target === "alpha.b.1";
    }

    case "beta": {
      return target === "beta.a.1";
    }

    case "all": {
      return true;
    }

    default: {
      return false;
    }
  }
}

interface ScopeExpected {
  readonly steps: readonly (readonly boolean[])[];
  readonly ssr: string;
  readonly reached: ReadonlySet<string>;
}

function recordScopeIsolation(
  fetching: ReadonlySet<ScopeTarget>,
  target: ScopeTarget,
  reach: Set<string>
): void {
  if (target === "alpha.a.2" && !fetching.has("alpha.a.1")) {
    reach.add("entry scope isolates siblings in the same definition");
  }

  if (target === "alpha.b.1" && !fetching.has("alpha.a.1") && !fetching.has("alpha.a.2")) {
    reach.add("definition scope isolates sibling definitions in the same namespace");
  }

  if (
    target === "beta.a.1" &&
    !fetching.has("alpha.a.1") &&
    !fetching.has("alpha.a.2") &&
    !fetching.has("alpha.b.1")
  ) {
    reach.add("namespace scope isolates sibling namespaces");
    reach.add("omitted scope observes all namespaces");
  }
}

function markUrgentScopes(
  currentScopes: readonly DynamicScopeName[],
  target: ScopeTarget,
  urgent: (boolean | undefined)[]
): void {
  for (const [index, scope] of currentScopes.entries()) {
    if (targetMatchesScope(scope, target)) {
      urgent[index] = true;
    }
  }
}

function markUrgentClear(
  had: readonly boolean[],
  urgent: (boolean | undefined)[],
  reach: Set<string>
): void {
  for (const [index, wasFetching] of had.entries()) {
    if (wasFetching) {
      urgent[index] = false;
      reach.add("clear() turns scope observer false during an Action");
    }
  }
}

function fetchingAfterMount(mount: ScopeMount, reach: Set<string>): Set<ScopeTarget> {
  const { hydrates, startedBeforeRender, beforeSubscribe } = mount;
  const fetching = new Set(startedBeforeRender);
  const before = fetching.size;

  switch (beforeSubscribe.kind) {
    case "start": {
      fetching.add(beforeSubscribe.target);
      break;
    }

    case "set":
    case "remove": {
      fetching.delete(beforeSubscribe.target);
      break;
    }

    case "clear": {
      fetching.clear();
      break;
    }

    case "nothing": {
      break;
    }

    default: {
      break;
    }
  }

  const first = hydrates ? "hydration" : "the first render";

  if (before > 0 && fetching.size === 0) {
    reach.add(`the last fetch ends between ${first} and the subscription`);
  }

  if (before === 0 && fetching.size > 0) {
    reach.add(`a fetch starts between ${first} and the subscription`);
  }

  return fetching;
}

function evaluateScopes(history: ScopeHistory): ScopeExpected {
  const reach = new Set<string>();
  const fetching = fetchingAfterMount(history.mount, reach);
  let dynamicScope: DynamicScopeName = history.initialDynamic;
  let inAction = false;
  let base: (boolean | undefined)[] = [undefined, undefined, undefined, undefined, undefined];
  let urgent: (boolean | undefined)[] = [undefined, undefined, undefined, undefined, undefined];

  const scopes = (): readonly DynamicScopeName[] => {
    return ["alpha.a.1", "alpha.a", "alpha", "all", dynamicScope];
  };

  const latestOf = (scope: DynamicScopeName): boolean => {
    return [...fetching].some((target) => {
      return targetMatchesScope(scope, target);
    });
  };

  const snapshot = (): boolean[] => {
    return scopes().map((scope, index) => {
      const latest = latestOf(scope);

      if (!inAction || base[index] === undefined) {
        return latest;
      }

      const shown = urgent[index] ?? base[index];

      if (shown && !latest) {
        reach.add("normal fetch end is held during an Action");
      }

      return shown;
    });
  };

  const steps: (readonly boolean[])[] = [snapshot()];

  for (const step of history.actions) {
    switch (step.kind) {
      case "start": {
        if (!fetching.has(step.target)) {
          fetching.add(step.target);
          recordScopeIsolation(fetching, step.target, reach);

          if (inAction) {
            markUrgentScopes(scopes(), step.target, urgent);
          }
        }

        break;
      }

      case "finish":
      case "set":
      case "remove": {
        fetching.delete(step.target);
        break;
      }

      case "clear": {
        const currentScopes = scopes();

        const had = currentScopes.map((scope) => {
          return latestOf(scope);
        });

        fetching.clear();

        if (inAction) {
          markUrgentClear(had, urgent, reach);
        }

        break;
      }

      case "switch": {
        if (dynamicScope !== step.scope) {
          dynamicScope = step.scope;
          reach.add("scope switch updates immediately");

          if (inAction) {
            base[4] = latestOf(dynamicScope);
            urgent[4] = undefined;
          }
        }

        break;
      }

      case "action starts": {
        if (!inAction) {
          inAction = true;
          base = scopes().map(latestOf);
          urgent = [undefined, undefined, undefined, undefined, undefined];
        }

        break;
      }

      case "action ends": {
        inAction = false;
        base = [undefined, undefined, undefined, undefined, undefined];
        urgent = [undefined, undefined, undefined, undefined, undefined];
        break;
      }

      default: {
        break;
      }
    }

    steps.push(snapshot());
  }

  return { steps, ssr: "false", reached: reach };
}

let scopeRuns = 0;

function SsrFetchingProbe({ scope }: { readonly scope: QueryScope | undefined }): ReactNode {
  return String(useIsFetching(scope));
}

function BeforeSubscribeProbe({ run }: { readonly run: () => void }): ReactNode {
  useLayoutEffect(() => {
    run();
  }, [run]);

  return null;
}

function withReadCallback(
  scope: QueryScope | undefined,
  onRead: () => void
): QueryScope | undefined {
  return scope === undefined
    ? undefined
    : new Proxy(scope, {
        has: (target, key) => {
          onRead();

          return Reflect.has(target, key);
        },
      });
}

async function driveScopes(
  history: ScopeHistory,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  scopeRuns += 1;
  const pending = new Map<ScopeTarget, PromiseWithResolvers<string>>();

  const makeFn = (prefix: string) => {
    return async (id: number): Promise<string> => {
      const target = `${prefix}.${id}`;

      const matched = SCOPE_TARGETS.find((candidate) => {
        return candidate === target;
      });

      const deferred = Promise.withResolvers<string>();

      if (matched !== undefined) {
        pending.set(matched, deferred);
      }

      return await deferred.promise;
    };
  };

  const alpha = defineQueries(`oracle-scope-alpha-${scopeRuns}`, {
    a: { fn: makeFn("alpha.a"), staleTime: 0 },
    b: { fn: makeFn("alpha.b"), staleTime: 0 },
  });

  const beta = defineQueries(`oracle-scope-beta-${scopeRuns}`, {
    a: { fn: makeFn("beta.a"), staleTime: 0 },
  });

  const client = createTestClient();

  const entryOfTarget = (target: ScopeTarget) => {
    switch (target) {
      case "alpha.a.1": {
        return alpha.a(1);
      }

      case "alpha.a.2": {
        return alpha.a(2);
      }

      case "alpha.b.1": {
        return alpha.b(1);
      }

      case "beta.a.1": {
        return beta.a(1);
      }

      default: {
        return alpha.a(1);
      }
    }
  };

  const scopeOfDynamic = (name: DynamicScopeName): QueryScope | undefined => {
    switch (name) {
      case "alpha.a.1": {
        return alpha.a(1);
      }

      case "alpha.a.2": {
        return alpha.a(2);
      }

      case "alpha.a": {
        return alpha.a;
      }

      case "alpha.b": {
        return alpha.b;
      }

      case "alpha": {
        return alpha;
      }

      case "beta": {
        return beta;
      }

      case "all": {
        return undefined;
      }

      default: {
        return undefined;
      }
    }
  };

  const ssrClient = createTestClient();
  const ssrFetch = ssrClient.query(alpha.a(1)).catch(() => {});

  let ssrHtml = "";

  try {
    ssrHtml = renderToString(
      <QueryProvider client={ssrClient}>
        <SsrFetchingProbe scope={alpha.a(1)} />
      </QueryProvider>
    );
  } finally {
    ssrClient.clear();
    await ssrFetch;
  }

  observe("ssr", ssrHtml);

  const values: boolean[] = [false, false, false, false, false];
  let dynamicScope: DynamicScopeName = history.initialDynamic;
  let shown = 0;
  let formerReads = 0;

  const showScope = (name: DynamicScopeName): QueryScope | undefined => {
    shown += 1;
    const own = shown;

    return withReadCallback(scopeOfDynamic(name), () => {
      if (own !== shown) {
        formerReads += 1;
      }
    });
  };

  let shownScope = showScope(dynamicScope);
  const starterRef: Starter = { current: undefined };

  function ScopeProbeView({
    index,
    scope,
  }: {
    readonly index: number;
    readonly scope: QueryScope | undefined;
  }): ReactNode {
    const value = useIsFetching(scope);

    useLayoutEffect(() => {
      values[index] = value;
    });

    return String(value);
  }

  const ScopeProbe = memo(ScopeProbeView);

  const start = (target: ScopeTarget) => {
    void client.query(entryOfTarget(target)).catch(() => {});
  };

  const beforeSubscribe = () => {
    const step = history.mount.beforeSubscribe;

    switch (step.kind) {
      case "start": {
        start(step.target);
        break;
      }

      case "set": {
        client.set(entryOfTarget(step.target), "manual");
        break;
      }

      case "remove": {
        client.remove(entryOfTarget(step.target));
        break;
      }

      case "clear": {
        client.clear();
        break;
      }

      case "nothing": {
        break;
      }

      default: {
        break;
      }
    }
  };

  const tree = (treeClient = client) => {
    return (
      <QueryProvider client={treeClient}>
        <BeforeSubscribeProbe run={beforeSubscribe} />
        <ScopeProbe index={0} scope={alpha.a(1)} />
        <ScopeProbe index={1} scope={alpha.a} />
        <ScopeProbe index={2} scope={alpha} />
        <ScopeProbe index={3} scope={undefined} />
        <ScopeProbe index={4} scope={shownScope} />
        <Upload starterRef={starterRef} />
      </QueryProvider>
    );
  };

  const container = document.createElement("div");
  document.body.append(container);
  let root: Root | undefined;
  let actionDeferred: PromiseWithResolvers<undefined> | undefined;
  const recoverable: string[] = [];

  try {
    if (history.mount.hydrates) {
      container.innerHTML = renderToString(tree(createTestClient()));
    }

    for (const target of history.mount.startedBeforeRender) {
      start(target);
    }

    await act(async () => {
      if (history.mount.hydrates) {
        root = hydrateRoot(container, tree(), {
          onRecoverableError: (error) => {
            recoverable.push(String(error));
          },
        });
      } else {
        root = createRoot(container);
        root.render(tree());
      }

      await flushMicrotasks();
    });
    observe("hydration errors", recoverable);
    observe("step", [...values]);

    await inOrder(history.actions.values(), async (step) => {
      await act(async () => {
        switch (step.kind) {
          case "start": {
            start(step.target);
            break;
          }

          case "finish": {
            const call = pending.get(step.target);

            if (call !== undefined) {
              pending.delete(step.target);

              if (step.outcome === "data") {
                call.resolve("ok");
              } else {
                call.reject(new Error("boom"));
              }
            }

            break;
          }

          case "set": {
            pending.delete(step.target);
            client.set(entryOfTarget(step.target), "manual");
            break;
          }

          case "remove": {
            pending.delete(step.target);
            client.remove(entryOfTarget(step.target));
            break;
          }

          case "clear": {
            pending.clear();
            client.clear();
            break;
          }

          case "switch": {
            if (dynamicScope !== step.scope) {
              dynamicScope = step.scope;
              shownScope = showScope(step.scope);
            }

            root?.render(tree());
            break;
          }

          case "action starts": {
            if (actionDeferred === undefined) {
              const open = Promise.withResolvers<undefined>();
              actionDeferred = open;
              starterRef.current?.(async () => {
                await open.promise;
              });
            }

            break;
          }

          case "action ends": {
            actionDeferred?.resolve(undefined);
            actionDeferred = undefined;
            break;
          }

          default: {
            break;
          }
        }

        await flushMicrotasks();
      });
      await act(async () => {
        await flushMicrotasks();
      });
      observe("step", [...values]);

      if (step.kind !== "switch") {
        observe("former scope reads", formerReads);
      }

      formerReads = 0;
    });
  } catch (error) {
    observe("crash", String(error));
  } finally {
    const created = root;

    await act(async () => {
      actionDeferred?.resolve(undefined);
      await flushMicrotasks();
      created?.unmount();
      await flushMicrotasks();
    });
    container.remove();
    shown += 1;
    formerReads = 0;
    client.clear();
    const fetching = client.query(alpha.a(1)).catch(() => {});
    client.clear();
    await fetching;
    observe("former scope reads", formerReads);
  }
}

const FETCHING_SCOPES = "fetching-scopes";

function checkScopes(
  _: ScopeHistory,
  observations: readonly Observation[],
  expected: ScopeExpected
): Verdict {
  const crash = crashed(observations, FETCHING_SCOPES);

  if (crash !== undefined) {
    return crash;
  }

  const ssr = observations.find((observation) => {
    return observation.checkpoint === "ssr";
  });

  const ssrVerdict = differs("ssr", FETCHING_SCOPES, ssr?.value, expected.ssr, "SSR useIsFetching");

  if (ssrVerdict !== undefined) {
    return ssrVerdict;
  }

  const hydration = observations.find((observation) => {
    return observation.checkpoint === "hydration errors";
  });

  const hydrationVerdict = differs(
    "hydration errors",
    FETCHING_SCOPES,
    hydration?.value,
    [],
    "useIsFetching rendered other HTML than on the server"
  );

  if (hydrationVerdict !== undefined) {
    return hydrationVerdict;
  }

  const actualSteps = observations.flatMap((observation) => {
    return observation.checkpoint === "step" ? [observation.value] : [];
  });

  for (const [index, owed] of expected.steps.entries()) {
    const verdict = differs(
      "step",
      FETCHING_SCOPES,
      actualSteps[index],
      owed,
      `useIsFetching scopes ${where(index)}`
    );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  const formerReads = observations.flatMap((observation) => {
    return observation.checkpoint === "former scope reads" ? [observation.value] : [];
  });

  return (
    differs(
      "former scope reads",
      FETCHING_SCOPES,
      formerReads,
      formerReads.map(() => {
        return 0;
      }),
      "useIsFetching reads a scope that no component shows"
    ) ?? pass
  );
}

const SCOPE_STATES = [
  "entry scope isolates siblings in the same definition",
  "definition scope isolates sibling definitions in the same namespace",
  "namespace scope isolates sibling namespaces",
  "omitted scope observes all namespaces",
  "scope switch updates immediately",
  "normal fetch end is held during an Action",
  "clear() turns scope observer false during an Action",
  "the last fetch ends between hydration and the subscription",
  "a fetch starts between hydration and the subscription",
  "the last fetch ends between the first render and the subscription",
  "a fetch starts between the first render and the subscription",
] as const;

const plainMount: ScopeMount = {
  hydrates: false,
  startedBeforeRender: [],
  beforeSubscribe: { kind: "nothing" },
};

const constructedScopes = [
  {
    name: "a fetch ends while a page hydrates",
    enters: ["the last fetch ends between hydration and the subscription"],
    build: (): ScopeHistory => {
      return {
        mount: {
          hydrates: true,
          startedBeforeRender: ["alpha.a.1"],
          beforeSubscribe: { kind: "set", target: "alpha.a.1" },
        },
        initialDynamic: "all",
        actions: [{ kind: "start", target: "alpha.a.1" }],
      };
    },
  },
  {
    name: "a fetch starts while a page hydrates",
    enters: ["a fetch starts between hydration and the subscription"],
    build: (): ScopeHistory => {
      return {
        mount: {
          hydrates: true,
          startedBeforeRender: [],
          beforeSubscribe: { kind: "start", target: "alpha.a.1" },
        },
        initialDynamic: "all",
        actions: [{ kind: "finish", target: "alpha.a.1", outcome: "data" }],
      };
    },
  },
  {
    name: "a fetch ends while the components mount",
    enters: ["the last fetch ends between the first render and the subscription"],
    build: (): ScopeHistory => {
      return {
        mount: {
          hydrates: false,
          startedBeforeRender: ["alpha.a.1"],
          beforeSubscribe: { kind: "clear" },
        },
        initialDynamic: "all",
        actions: [{ kind: "start", target: "alpha.a.1" }],
      };
    },
  },
  {
    name: "a fetch starts while the components mount",
    enters: ["a fetch starts between the first render and the subscription"],
    build: (): ScopeHistory => {
      return {
        mount: {
          hydrates: false,
          startedBeforeRender: [],
          beforeSubscribe: { kind: "start", target: "beta.a.1" },
        },
        initialDynamic: "beta",
        actions: [{ kind: "finish", target: "beta.a.1", outcome: "failure" }],
      };
    },
  },
  {
    name: "entry, definition, namespace, and omitted scopes isolate across namespaces",
    enters: [
      "entry scope isolates siblings in the same definition",
      "definition scope isolates sibling definitions in the same namespace",
      "namespace scope isolates sibling namespaces",
      "omitted scope observes all namespaces",
      "scope switch updates immediately",
    ],
    build: (): ScopeHistory => {
      return {
        mount: plainMount,
        initialDynamic: "alpha.a.1",
        actions: [
          { kind: "start", target: "alpha.a.2" },
          { kind: "finish", target: "alpha.a.2", outcome: "data" },
          { kind: "start", target: "alpha.b.1" },
          { kind: "switch", scope: "alpha.b" },
          { kind: "finish", target: "alpha.b.1", outcome: "data" },
          { kind: "start", target: "beta.a.1" },
          { kind: "switch", scope: "beta" },
          { kind: "finish", target: "beta.a.1", outcome: "failure" },
        ],
      };
    },
  },
  {
    name: "normal fetch end is held during an Action while clear() turns false at once",
    enters: [
      "normal fetch end is held during an Action",
      "clear() turns scope observer false during an Action",
    ],
    build: (): ScopeHistory => {
      return {
        mount: plainMount,
        initialDynamic: "all",
        actions: [
          { kind: "action starts" },
          { kind: "start", target: "alpha.a.1" },
          { kind: "finish", target: "alpha.a.1", outcome: "data" },
          { kind: "start", target: "beta.a.1" },
          { kind: "clear" },
          { kind: "action ends" },
        ],
      };
    },
  },
  {
    name: "same-tier definition, namespace, and omitted scopes switch cleanly",
    enters: ["scope switch updates immediately"],
    build: (): ScopeHistory => {
      return {
        mount: plainMount,
        initialDynamic: "alpha.a",
        actions: [
          { kind: "start", target: "alpha.b.1" },
          { kind: "switch", scope: "alpha.b" },
          { kind: "switch", scope: "alpha.a" },
          { kind: "finish", target: "alpha.b.1", outcome: "data" },
          { kind: "start", target: "beta.a.1" },
          { kind: "switch", scope: "alpha" },
          { kind: "switch", scope: "beta" },
          { kind: "switch", scope: "all" },
          { kind: "finish", target: "beta.a.1", outcome: "data" },
        ],
      };
    },
  },
] as const;

oracleProperty({
  id: "delivery/fetching-scopes",
  law: {
    statement:
      "Across multiple namespaces and definitions, useIsFetching isolates entry, definition, namespace, and omitted scopes, updates on scope switch and no longer reads the scope it showed before, also after it unmounts, delivers false -> true and clear() outside startTransition during an Action while holding normal true -> false until the Action ends, and always returns false on the server.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-14: useIsFetching subscribes to one boolean for its scope. The start of a fetch and clear() are delivered outside a transition. A normal end is delivered inside one, with the new data. It returns false on a server, so that hydration matches.",
    limits: "Fetches are triggered via client.query; no useQuery components are mounted.",
  },
  histories: {
    arbitrary: scopeHistoriesArb,
    states: SCOPE_STATES,
    runs: 40,
    fixedSeeds: [20_261_211],
    constructed: constructedScopes,
  },
  model: evaluateScopes,
  reached: (_, __, expected) => {
    return [...expected.reached];
  },
  driver: driveScopes,
  check: checkScopes,
  calibrations: [
    {
      name: "a component keeps observing the scope it showed before",
      law: FETCHING_SCOPES,
      history: {
        constructed: "same-tier definition, namespace, and omitted scopes switch cleanly",
      },
      corrupt: (trace) => {
        return trace.map((observation) => {
          return observation.checkpoint === "former scope reads"
            ? { ...observation, value: 1 }
            : observation;
        });
      },
    },
    {
      name: "namespace scope leaks fetches from another namespace",
      law: FETCHING_SCOPES,
      history: {
        constructed: "entry, definition, namespace, and omitted scopes isolate across namespaces",
      },
      corrupt: (trace) => {
        let seen = 0;

        return trace.map((observation) => {
          if (observation.checkpoint !== "step") {
            return observation;
          }

          const current = seen;
          seen += 1;

          return current === 6
            ? { ...observation, value: [false, false, true, true, false] }
            : observation;
        });
      },
    },
    {
      name: "useIsFetching stays true after a fetch that ended while the page hydrated",
      law: FETCHING_SCOPES,
      history: { constructed: "a fetch ends while a page hydrates" },
      corrupt: (trace) => {
        let seen = 0;

        return trace.map((observation) => {
          if (observation.checkpoint !== "step") {
            return observation;
          }

          seen += 1;

          return seen === 1
            ? { ...observation, value: [true, true, true, true, true] }
            : observation;
        });
      },
    },
    {
      name: "SSR useIsFetching returns true during a running fetch",
      law: FETCHING_SCOPES,
      history: {
        constructed: "entry, definition, namespace, and omitted scopes isolate across namespaces",
      },
      corrupt: (trace) => {
        return trace.map((observation) => {
          return observation.checkpoint === "ssr" ? { ...observation, value: "true" } : observation;
        });
      },
    },
  ],
  owns: [
    "src/react/use-is-fetching.ts#useIsFetching",
    "src/core/query-client.ts#createQueryClient",
    "src/core/notify.ts#createNotifier",
  ],
});
