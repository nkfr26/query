// @vitest-environment happy-dom

/*
This oracle owns optimistic updates: what `useQuery` shows as `data` and `confirmed` while
mutations with `optimistic` run and after they end, which entries a mutation's `optimistic` makes
it invalidate and wait for, and which errors of the app's updaters it reports. It owns
`src/core/optimistic.ts#predictionFor`, `src/core/define-mutation.ts#defineMutation`,
`src/react/use-mutation.ts#useMutation`, the parts of `src/react/use-base-query.ts` that hold and
apply predictions, and the client's side of them (`src/core/query-client.ts#createQueryClient`).

```tsx
const { mutate } = useMutation(bump);
startTransition(async () => {
  await mutate({ input, optimistic: ({ set }) => { set(itemQueries.item(1), (old) => ({ ...old, value: old.value + 1 })); } });
});
// → useQuery(itemQueries.item(1)) shows data.value + 1 at once, and confirmed unchanged;
// the mutation waits for the refetch of item 1, even outside invalidates and awaits;
// when it ends, data and confirmed are the refetched value
```

What does a component show while mutations with `optimistic` run? Its confirmed data with the
updaters it received applied, in the order the mutations started, until every Action has ended;
then the server's data, without any updater. With `useActionState`, a call that waited in the queue
starts only once the one before it has ended, so the server's data may show from then on.

Three parts decide each result. The mutations: each holds its updaters from its start until its
`fn` fails, or until the refetches of the entries its `set` points to end; until then a component
that starts to show one of those entries receives them. The components: a component keeps the
updaters it received, and the data it showed when the Action started, until every Action ends; a
component that waits in its fallback for data when a mutation starts receives its updaters when it
shows again. The cache: the server's values arrive through refetches and `updates`, never through
an updater. A queued call splits the Actions when it starts while no other one runs: React may show
the results of the Actions before it at once, or as late as when every Action has ended.

The laws:

- Predicted. For every history, while an Action runs, a component shows as `data` the data it showed
  when the Action started, or when it first committed during it, with the updaters it received
  applied in the order their mutations started, skipping an updater that throws, and as `confirmed`
  that data without them; a component that mounts while an Action runs applies a prediction only to
  data from before that mutation's refetch. Once a call queued by `useActionState` starts while
  no other Action runs, a component may instead show the data from that moment, and may leave out the
  updaters of the mutations that had ended; it never applies an updater to data from after its
  mutation ended.
- Settled. For every history, once no Action runs, a component shows as `data` and `confirmed` the
  data in the cache, with no updater.
- Refetches. For every successful mutation, each entry its `set` points to, except those `updates`
  wrote or removed, is invalidated, and the mutation waits for its refetch, also outside
  `invalidates` and `awaits` and with a definition's `staleTime: Infinity`; a mutation whose
  `optimistic` throws gets no such entry; calls through `useActionState` run one at a time; a
  mutation whose `toError` throws rejects and reaches the caller's Error Boundary.
- Reports. For every history, an updater that throws is reported once, when a component first
  renders it, and an `optimistic` that throws is reported once, when the mutation is called.
- Renders. For every history, a component commits a new render only when `data` or `confirmed`
  changes by `Object.is`, when it shows again after its fallback, when it receives an updater that
  leaves its data as it was, when every Action ends, or a queued call splits them, or such a call
  ends or another component unmounts after that, after such an updater or a change of its data, or
  when it renders for a reason of its own.

How the oracle knows: the model steps the cache, the mutations, the components, and the Action
through each action, and predicts what each component shows, how many times `fn` was asked for each
entry, how each mutation's promise settled, how many errors were reported, and which components may
commit once with the objects they showed. After a split it predicts every view the component may
show, because React documents only that an Action's updates show once it ended. The driver renders
two components and a caller under one `QueryProvider`, calls the real `useMutation`'s `mutate` with
`optimistic`, answers each `fn` of the queries and mutations as the history decides, records every
commit, and gives a code to each object a component commits. A history can mount a component in the
microtask that writes a fetch's data, and can make one refetch of a mutation write or remove the
entry of another.

Limits: time does not pass; components read `data` and `confirmed`; one definition of queries with
two entries; four definitions of mutations that differ in `invalidates` and `awaits`, called with
`mutate` inside or outside a transition, or the first through `action` and `useActionState`; no
mutation is called after one escalated, and none is queued behind one that escalates; no render
throws to an Error Boundary but the caller's (a fetch without data never fails); a component cleared
during an Action does not restart a fetch removed by `updates` while it stays in its fallback
(whether React renders it again depends on how the Action started, also after the Action ends); for
the same reason, an entry that `clear()` empties again during an Action, while a component in its
fallback waits for it, is not fetched again, written, or answered, and the component is not
unmounted, before the Action ends; after a queued call splits the Actions, no component in its
fallback needs a new fetch before or as they end (React decides when it renders again); in
StrictMode, no component that waits in its fallback during an Action shows an entry whose refetch
failed before the Action ends; after `clear()` while an Action runs, or once it shows again during
one, a component that showed its entry is not checked until the Action ends (with a prediction it
keeps its fallback until then, unless React renders it outside a transition; whether React renders
it again before then depends on how the Action started, so the fetches of its entries are not
checked either), and reports are not checked after any `clear()`; after a mutation escalates while
an Action runs, only the mutations' promises right after it and the caller once every mutation has
settled are checked (React recovers from the caller's throw by rendering every pending update at
once: a component with updates in the Action may show its fallback, and the root may hold every
render until the Action ends, also one that mounts or unmounts a component; which entries the client
observes, and so which it refetches and which refetches a mutation waits for, follows the renders
React commits).
*/

import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
  act,
  memo,
  StrictMode,
  Suspense,
  useActionState,
  useLayoutEffect,
  useState,
  useTransition,
} from "react";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { ErrorBoundary } from "react-error-boundary";
import { vi } from "vite-plus/test";

import {
  defineMutation,
  defineQueries,
  QueryProvider,
  useMutation,
  useQueries,
  useQuery,
} from "../../src/index.ts";
import type {
  MutationResult,
  QueryClient,
  QueryContext,
  QueryEntry,
  QueryResult,
} from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";
import { isolateReact } from "../support/isolate-react.ts";

type Input = 1 | 2;

type Absent = "absent";

type OptimisticKind =
  | "entry"
  | "definition"
  | "value"
  | "throwing updater"
  | "throwing optimistic"
  | "none";

interface SlotConfig {
  readonly kind: "query" | "queries";
  readonly input: Input;
  readonly mounted: boolean;
}

interface MutateStep {
  readonly kind: "mutate";
  readonly target: Input;
  readonly by: number;
  // 0: defaults; 1: awaits []; 2: invalidates by input; 3: invalidates by input and awaits [].
  readonly definition: 0 | 1 | 2 | 3;
  readonly invalidates: "none" | "named";
  readonly updates: "set" | "remove" | "none";
  readonly otherRefetchWritesTarget: "set" | "remove" | "none";
  readonly optimistic: OptimisticKind;
  // "transition": mutate in useTransition's startTransition; "direct": mutate outside any
  // transition; "action": useMutation's action through useActionState, which runs one at a time
  // and always uses definition 0; "mounting": the step mounts the first unmounted slot, and a
  // layout effect of that commit, after the slot's own, calls mutate outside any transition before
  // the slot subscribes ("direct" when both slots are mounted).
  readonly via: "transition" | "direct" | "action" | "mounting";
}

type Action =
  | MutateStep
  // "escalation": fn fails with an error that toError throws, which useMutation sends to the
  // caller's Error Boundary.
  | {
      readonly kind: "settle";
      readonly which: "oldest" | "newest";
      readonly result: "success" | "failure" | "escalation";
    }
  | { readonly kind: "answer"; readonly input: Input; readonly result: "data" | "failure" }
  | { readonly kind: "mount as data arrives"; readonly input: Input }
  | { readonly kind: "server edits"; readonly input: Input }
  | { readonly kind: "invalidate"; readonly input: Input }
  | { readonly kind: "toggle"; readonly slot: 0 | 1 }
  // The component renders again outside a transition, for a reason of its own.
  | { readonly kind: "rerender"; readonly slot: 0 | 1 }
  | { readonly kind: "reorder"; readonly slot: 0 | 1 }
  | { readonly kind: "clear" };

type ActionOf<K extends Action["kind"]> = Extract<Action, { readonly kind: K }>;

interface History {
  readonly strict: boolean;
  readonly definitionStaleTime: number | Absent;
  readonly slots: readonly [SlotConfig, SlotConfig];
  readonly actions: readonly Action[];
}

const input: fc.Arbitrary<Input> = fc.constantFrom(1, 2);

const mutate: fc.Arbitrary<MutateStep> = fc.record({
  kind: fc.constant("mutate" as const),
  target: input,
  by: fc.constantFrom(1, 5),
  definition: fc.constantFrom<0 | 1 | 2 | 3>(0, 1, 2, 3),
  invalidates: fc.constantFrom("none" as const, "named" as const),
  updates: fc.constantFrom("none" as const, "none" as const, "set" as const, "remove" as const),
  otherRefetchWritesTarget: fc.constantFrom(
    "none" as const,
    "none" as const,
    "set" as const,
    "remove" as const
  ),
  optimistic: fc.constantFrom<OptimisticKind>(
    "entry",
    "entry",
    "definition",
    "value",
    "throwing updater",
    "throwing optimistic",
    "none"
  ),
  via: fc.constantFrom(
    "transition" as const,
    "direct" as const,
    "action" as const,
    "mounting" as const
  ),
});

const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 4, arbitrary: mutate },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("settle" as const),
      which: fc.constantFrom("oldest" as const, "newest" as const),
      result: fc.constantFrom(
        "success" as const,
        "success" as const,
        "failure" as const,
        "success" as const,
        "escalation" as const
      ),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("answer" as const),
      input,
      result: fc.constantFrom("data" as const, "data" as const, "failure" as const),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("server edits" as const), input }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("invalidate" as const), input }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("toggle" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("rerender" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("reorder" as const),
      slot: fc.constantFrom<0 | 1>(0, 1),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("clear" as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("mount as data arrives" as const), input }),
  }
);

const refetchedMount: fc.Arbitrary<readonly Action[]> = fc
  .record({
    before: fc.array(action, { maxLength: 6 }),
    call: mutate,
    optimistic: fc.constantFrom<OptimisticKind>("entry", "definition", "value"),
    between: fc.array(action, { maxLength: 1 }),
    after: fc.array(action, { maxLength: 6 }),
  })
  .map(({ before, call, optimistic, between, after }) => {
    return [
      ...before,
      { ...call, updates: "none", optimistic },
      { kind: "settle", which: "newest", result: "success" },
      ...between,
      { kind: "mount as data arrives", input: call.target },
      ...after,
    ];
  });

const settleOldest: fc.Arbitrary<Action> = fc.record({
  kind: fc.constant("settle" as const),
  which: fc.constant("oldest" as const),
  result: fc.constantFrom("success" as const, "failure" as const),
});

const queuedActions: fc.Arbitrary<readonly Action[]> = fc
  .record({
    before: fc.array(action, { maxLength: 3 }),
    calls: fc.array(mutate, { minLength: 2, maxLength: 3 }),
    first: settleOldest,
    later: mutate,
    between: fc.array(action, { maxLength: 2 }),
    second: settleOldest,
    after: fc.array(action, { maxLength: 6 }),
  })
  .map(({ before, calls, first, later, between, second, after }) => {
    return [
      ...before,
      ...calls.map((call): Action => {
        return { ...call, via: "action" };
      }),
      first,
      later,
      ...between,
      second,
      ...after,
    ];
  });

const failedRefetchInFallback: fc.Arbitrary<readonly Action[]> = fc
  .record({
    before: fc.array(action, { maxLength: 2 }),
    id: input,
    between: fc.array(action, { maxLength: 1 }),
    after: fc.array(action, { maxLength: 6 }),
  })
  .map(({ before, id, between, after }) => {
    return [
      ...before,
      { kind: "clear" },
      { kind: "answer", input: id, result: "data" },
      { kind: "invalidate", input: id },
      { kind: "answer", input: id, result: "failure" },
      ...between,
      { kind: "answer", input: id === 1 ? 2 : 1, result: "data" },
      ...after,
    ];
  });

const actions: fc.Arbitrary<readonly Action[]> = fc.oneof(
  { weight: 4, arbitrary: fc.array(action, { maxLength: 20 }) },
  { weight: 1, arbitrary: refetchedMount },
  { weight: 1, arbitrary: queuedActions },
  { weight: 1, arbitrary: failedRefetchInFallback }
);

const slotConfig = (
  inputs: fc.Arbitrary<Input>,
  kinds: fc.Arbitrary<"query" | "queries">
): fc.Arbitrary<SlotConfig> => {
  return fc.record({ kind: kinds, input: inputs, mounted: fc.boolean() });
};

const generated: fc.Arbitrary<History> = fc.record({
  strict: fc.boolean(),
  definitionStaleTime: fc.constantFrom<number | Absent>("absent", Infinity),
  slots: fc.tuple(
    slotConfig(fc.constant(1), fc.constant("query")),
    slotConfig(input, fc.constantFrom("query" as const, "queries" as const))
  ),
  actions,
});

interface Item {
  readonly id: Input;
  readonly value: number;
}

interface ResultView {
  readonly data: unknown;
  readonly confirmed: unknown;
}

type View =
  | { readonly status: "unmounted" }
  | { readonly status: "loading" }
  // `results` is undefined when only the status is owed.
  | { readonly status: "shown"; readonly results: readonly ResultView[] | undefined };

type Outcome = "pending" | "success" | "failure" | "rejected";

interface Step {
  // undefined when nothing is owed (see the limits).
  readonly views: readonly (View | undefined)[];
  readonly viewsAfterSplits: readonly (readonly (readonly ResultView[])[])[];
  // The caller after an escalation, once no Action holds its Error Boundary back; undefined while
  // one does.
  readonly caller: string | undefined;
  // For each entry, how many times fn was asked for it; undefined while it is not owed (see the
  // limits).
  readonly asked: readonly (number | undefined)[];
  readonly outcomes: readonly Outcome[];
  // undefined when reports are not owed (after a clear()).
  readonly reports: readonly string[] | undefined;
  readonly action: boolean;
  readonly catchUp: readonly number[];
  readonly atMount: { readonly slot: number; readonly view: View | undefined } | undefined;
}

interface Expected {
  readonly steps: readonly Step[];
  readonly reach: readonly string[];
  readonly leftOut: boolean;
  readonly escalated: boolean;
}

type CacheSettled =
  | { readonly kind: "empty" }
  | { readonly kind: "failed" }
  | {
      readonly kind: "data";
      readonly data: Item;
      readonly invalidated?: true;
      readonly removed?: true;
    };

interface ModelCall {
  readonly input: Input;
  answered: boolean;
}

interface CacheEntry {
  settled: CacheSettled;
  mark: boolean;
  fetch: ModelCall | undefined;
  readonly observers: Set<number>;
  // clear() ran again during an Action, so React decides when the component waiting for the entry
  // asks for it again.
  undecided: boolean;
}

interface MutationModel {
  readonly index: number;
  readonly step: MutateStep;
  startOrder: number;
  clears: number;
  phase: "queued" | "fn" | "awaiting" | "done";
  outcome: Outcome;
  // The client holds its updaters until then; `keys` narrows them once it invalidates.
  holding: boolean;
  keys: "all" | Set<Input>;
  readonly awaiting: Map<Input, ModelCall>;
  // An Action runs for it: its caller's transition, or a component's that received it.
  opened: boolean;
  reported: boolean;
}

interface Split {
  readonly base: readonly Item[];
  readonly ended: ReadonlySet<number>;
}

interface SlotModel {
  readonly index: number;
  readonly config: SlotConfig;
  inputs: readonly Input[];
  mounted: boolean;
  phase: "pending" | "hidden" | "shown";
  observing: boolean;
  // The fetches it suspended on since it last committed; React renders it again when any of them
  // ends, also one that an earlier render suspended on.
  waitingFor: readonly ModelCall[];
  base: readonly Item[] | undefined;
  // The mutations whose updaters it received, per entry, in the order they arrived.
  received: Map<Input, number[]>;
  splits: readonly Split[];
  unknown: boolean;
  clearedInAction: boolean;
  subscribedInOldOrder: boolean;
  catchUpAtActionEnd: boolean;
}

function inputsOf(config: SlotConfig): readonly Input[] {
  return config.kind === "queries" ? [1, 2] : [config.input];
}

function scopeOf(step: MutateStep): readonly Input[] {
  return step.optimistic === "definition" ? [1, 2] : [step.target];
}

function apply(step: MutateStep, index: number, id: Input, old: Item): Item | "throws" {
  if (step.optimistic === "throwing updater") {
    return "throws";
  }

  if (step.optimistic === "value") {
    return { id: step.target, value: 1000 + index };
  }

  return id === step.target ? { ...old, value: old.value + step.by } : old;
}

function model(history: History): Expected {
  let generation = 0;
  let leftOut = false;
  const reports: string[] = [];
  let cleared = false;
  // A mutation escalated while an Action ran: what renders from then on is React's to decide, and
  // what the client observes follows it, so the model records no step after that one.
  let recovered = false;
  let escalated = false;
  let split = false;
  let starts = 0;
  let queuedStart: MutationModel | undefined;

  const server = new Map<Input, number>([
    [1, 10],
    [2, 20],
  ]);

  const cache = new Map<Input, CacheEntry>();
  const calls: ModelCall[] = [];
  const mutations: MutationModel[] = [];
  const reach = new Set<string>();
  const steps: Step[] = [];
  const infinite = history.definitionStaleTime === Infinity;

  const slots: SlotModel[] = history.slots.map((config, index) => {
    return {
      index,
      config,
      inputs: inputsOf(config),
      mounted: false,
      phase: "pending",
      observing: false,
      waitingFor: [],
      base: undefined,
      received: new Map(),
      splits: [],
      unknown: false,
      clearedInAction: false,
      subscribedInOldOrder: false,
      catchUpAtActionEnd: false,
    };
  });

  let catchUp: number[] = [];
  let atMount: Step["atMount"];

  const itemOf = (id: Input): Item => {
    return { id, value: server.get(id) ?? 0 };
  };

  const dataOf = (id: Input): Item | undefined => {
    const settled = cache.get(id)?.settled;

    return settled?.kind === "data" ? settled.data : undefined;
  };

  const windowOpen = () => {
    return mutations.some((mutation) => {
      return mutation.phase !== "done" && mutation.opened;
    });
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
      observers: new Set(),
      undecided: false,
    };

    cache.set(id, created);

    return created;
  };

  const latestOf = (slot: SlotModel): Item[] => {
    return slot.inputs.flatMap((id) => {
      const data = dataOf(id);

      return data === undefined ? [] : [data];
    });
  };

  let stillShown = new Map<SlotModel, Item[]>();

  const isInvalidatedAtRest = (id: Input): boolean => {
    const entry = cache.get(id);

    return (
      entry !== undefined &&
      entry.fetch === undefined &&
      !(entry.settled.kind === "data" && entry.settled.removed === true) &&
      (entry.mark || (entry.settled.kind === "data" && entry.settled.invalidated === true))
    );
  };

  // The Action starts: each shown component keeps what it shows now.
  const openWindow = () => {
    for (const slot of slots) {
      if (slot.mounted && slot.phase === "shown") {
        const shown = stillShown.get(slot);
        slot.base = shown ?? latestOf(slot);
        slot.catchUpAtActionEnd ||= shown !== undefined;
      }
    }
  };

  // React applies what the Action held, and drops the updaters, in one render of each component
  // they reached.
  const closeWindow = () => {
    for (const slot of slots) {
      if (slot.mounted && slot.catchUpAtActionEnd) {
        catchUp.push(slot.index);
      }

      // It may show again only now, and then StrictMode runs its effects once more.
      leftOut ||=
        history.strict && slot.mounted && slot.unknown && slot.inputs.some(isInvalidatedAtRest);

      // Once a queued action split the Actions, React may render it again as they end.
      leftOut ||= split && slot.mounted && slot.phase === "hidden" && needsFetch(slot);

      slot.base = undefined;
      slot.received = new Map();
      slot.splits = [];
      slot.unknown = false;
      slot.catchUpAtActionEnd = false;
    }

    split = false;

    for (const entry of cache.values()) {
      entry.undecided = false;
    }
  };

  const catchUpAfterSplit = () => {
    for (const slot of slots) {
      if (slot.splits.length > 0 && slot.catchUpAtActionEnd) {
        catchUp.push(slot.index);
      }
    }
  };

  const splitActions = (next: MutationModel) => {
    const alone = mutations.every((other) => {
      return other === next || !other.opened || other.phase === "done" || other.phase === "queued";
    });

    if (!alone) {
      return;
    }

    reach.add("a queued action starts while no other Action runs");
    split = true;
    queuedStart = undefined;

    const ended = new Set(
      mutations.flatMap(({ index, phase }) => {
        return phase === "done" ? [index] : [];
      })
    );

    for (const slot of slots) {
      if (slot.mounted && slot.phase === "shown") {
        slot.splits = [...slot.splits, { base: latestOf(slot), ended }];
      }
    }

    catchUpAfterSplit();
  };

  const splitAtStepEnd = () => {
    if (queuedStart?.phase === "fn") {
      splitActions(queuedStart);
    }

    queuedStart = undefined;
  };

  const touch = (id: Input, data: Item) => {
    const previous = dataOf(id);

    if (windowOpen() && (previous === undefined || previous.value !== data.value)) {
      for (const slot of slots) {
        if (slot.inputs.includes(id)) {
          slot.catchUpAtActionEnd = true;
        }
      }
    }
  };

  // Holds while the mutation runs, until its refetch of the entry ended or it stopped holding.
  const holds = (mutation: MutationModel, id: Input): boolean => {
    return (
      mutation.phase !== "done" &&
      mutation.holding &&
      (mutation.keys === "all" || mutation.keys.has(id)) &&
      scopeOf(mutation.step).includes(id)
    );
  };

  const waitsForData = (slot: SlotModel) => {
    return slot.inputs.some((each) => {
      return dataOf(each) === undefined;
    });
  };

  const renders = (slot: SlotModel, mutation: MutationModel) => {
    if (
      mutation.step.optimistic === "throwing updater" &&
      !mutation.reported &&
      slot.phase === "shown" &&
      !slot.unknown
    ) {
      mutation.reported = true;
      reports.push(`updater ${mutation.index}`);
      reach.add("an updater throws");
    }
  };

  const receive = (slot: SlotModel, mutation: MutationModel, id: Input) => {
    const wasOpen = windowOpen();
    const list = slot.received.get(id) ?? [];

    if (!list.includes(mutation.index)) {
      slot.received.set(id, [...list, mutation.index]);
    }

    mutation.opened = true;

    if (!wasOpen) {
      openWindow();
    }

    const old = { id, value: 0 };
    const next = apply(mutation.step, mutation.index, id, old);

    if (next === "throws" || next === old) {
      catchUp.push(slot.index);
      slot.catchUpAtActionEnd = true;
    }

    renders(slot, mutation);
  };

  // The call runs: its optimistic gives the updaters, which the client hands to each component that
  // shows an entry the set points to and has data for each of its entries, and fn is called.
  const start = (mutation: MutationModel) => {
    const { step } = mutation;
    mutation.phase = "fn";
    starts += 1;
    mutation.startOrder = starts;
    // The client counts clear() calls from when the call runs, not from when it was queued.
    mutation.clears = generation;
    mutation.holding = step.optimistic !== "none" && step.optimistic !== "throwing optimistic";

    if (step.optimistic === "throwing optimistic") {
      reach.add("optimistic throws");
      reports.push(`optimistic ${mutation.index}`);
    }

    if (!mutation.holding) {
      return;
    }

    for (const id of cache.keys()) {
      for (const slot of slots) {
        if (
          holds(mutation, id) &&
          slot.observing &&
          slot.inputs.includes(id) &&
          cache.get(id)?.observers.has(slot.index) === true
        ) {
          if (waitsForData(slot)) {
            reach.add("a mutation starts while a component it predicts waits for data");
          } else {
            receive(slot, mutation, id);
          }
        }
      }
    }
  };

  const end = (mutation: MutationModel) => {
    const wasOpen = windowOpen();
    mutation.phase = "done";
    mutation.holding = false;

    if (mutation.outcome === "pending") {
      mutation.outcome = "success";
    }

    // useActionState runs the next queued action once this one ends.
    const next = mutations.find((candidate) => {
      return candidate.phase === "queued";
    });

    if (mutation.step.via === "action" && next !== undefined) {
      reach.add("a queued action starts");

      queuedStart = next;
      splitActions(next);
      start(next);
    } else if (mutation.step.via === "action" && split && windowOpen()) {
      reach.add("a queued action ends while an Action that started after it runs");
      catchUpAfterSplit();
    }

    if (wasOpen && !windowOpen()) {
      closeWindow();
    } else if (
      windowOpen() &&
      slots.some((slot) => {
        return [...slot.received.values()].some((list) => {
          return list.includes(mutation.index);
        });
      })
    ) {
      reach.add("a mutation a component received ends while another Action runs");
    }
  };

  const release = (id: Input, call: ModelCall) => {
    for (const mutation of mutations) {
      if (mutation.keys !== "all" && mutation.awaiting.get(id) === call) {
        mutation.keys.delete(id);
      }
    }
  };

  const endFetch = (id: Input, call: ModelCall) => {
    release(id, call);

    for (const mutation of mutations) {
      if (mutation.phase === "awaiting" && mutation.awaiting.get(id) === call) {
        mutation.awaiting.delete(id);

        if (mutation.awaiting.size === 0) {
          end(mutation);
        }
      }
    }
  };

  const cancel = (id: Input) => {
    const entry = cache.get(id);
    const call = entry?.fetch;

    if (entry !== undefined && call !== undefined) {
      leftOut ||= entry.undecided;
      entry.fetch = undefined;
      endFetch(id, call);
    }
  };

  const isRunning = (call: ModelCall): boolean => {
    return cache.get(call.input)?.fetch === call;
  };

  const startFetch = (id: Input): ModelCall => {
    const entry = build(id);
    const call: ModelCall = { input: id, answered: false };
    calls.push(call);
    const previous = entry.fetch;
    leftOut ||= entry.undecided;
    entry.fetch = call;
    entry.mark = false;

    // A restarted fetch keeps whoever waited on the one it replaced.
    for (const slot of slots) {
      slot.waitingFor = slot.waitingFor.map((waited) => {
        return waited === previous ? call : waited;
      });
    }

    for (const mutation of mutations) {
      if (previous !== undefined && mutation.awaiting.get(id) === previous) {
        mutation.awaiting.set(id, call);
      }
    }

    return call;
  };

  const setData = (id: Input, data: Item) => {
    touch(id, data);
    cancel(id);
    build(id).settled = { kind: "data", data };
    build(id).mark = false;
  };

  const removeEntry = (id: Input) => {
    const entry = cache.get(id);

    if (entry === undefined) {
      return;
    }

    cancel(id);

    if (entry.observers.size === 0) {
      cache.delete(id);
    } else if (entry.settled.kind === "data") {
      entry.settled = { kind: "data", data: entry.settled.data, removed: true };
    }
  };

  // It receives the updaters the client holds for its entries. The render it commits applied them,
  // so receiving them leaves its data as it was.
  const receiveHeld = (slot: SlotModel, state: string) => {
    const inStartOrder = mutations.toSorted((a, b) => {
      return a.startOrder - b.startOrder;
    });

    for (const id of slot.inputs) {
      for (const mutation of inStartOrder) {
        if (holds(mutation, id) && mutation.clears === generation) {
          reach.add(state);
          receive(slot, mutation, id);
          catchUp.push(slot.index);
        }
      }
    }
  };

  const fetchInvalidated = (slot: SlotModel, state?: string) => {
    for (const id of slot.inputs) {
      if (isInvalidatedAtRest(id)) {
        if (state !== undefined) {
          reach.add(state);
        }

        startFetch(id);
      }
    }
  };

  const subscribe = (slot: SlotModel) => {
    slot.observing = true;

    for (const id of slot.inputs) {
      build(id).observers.add(slot.index);
    }

    receiveHeld(slot, "a component receives updaters as it mounts");
    fetchInvalidated(slot, "invalidated data is fetched on mount");
  };

  const catchUpOnReorder = (slot: SlotModel) => {
    slot.subscribedInOldOrder = false;
    catchUp.push(slot.index);

    if (windowOpen()) {
      slot.catchUpAtActionEnd = true;
    }
  };

  const commit = (slot: SlotModel) => {
    const revealed = slot.phase === "hidden";
    slot.phase = "shown";
    slot.waitingFor = [];
    slot.clearedInAction = false;

    if (slot.subscribedInOldOrder) {
      reach.add(
        "a useQueries component shows again after it reordered its entries in its fallback"
      );
      catchUpOnReorder(slot);
      fetchInvalidated(slot);
    }

    if (windowOpen() && revealed) {
      slot.unknown = true;
    } else if (windowOpen() && !slot.observing) {
      reach.add("a component mounts during an Action");
      slot.base = latestOf(slot);
    }

    if (!slot.observing) {
      subscribe(slot);
    } else if (revealed) {
      receiveHeld(slot, "a component receives updaters as it shows again");

      // StrictMode runs the effects of a component that shows again once more, as for a mount.
      if (history.strict && slot.unknown) {
        leftOut ||= slot.inputs.some(isInvalidatedAtRest);
      } else if (history.strict) {
        fetchInvalidated(
          slot,
          "in StrictMode, invalidated data is fetched as a component shows again"
        );
      }
    }
  };

  const renderSlot = (slot: SlotModel) => {
    for (const id of slot.inputs) {
      const entry = cache.get(id);

      if (entry?.settled.kind === "data" || entry?.fetch !== undefined) {
        continue;
      }

      if (entry?.settled.kind === "failed") {
        leftOut = true;
        continue;
      }

      startFetch(id);
    }

    const missing = slot.inputs.find((id) => {
      return dataOf(id) === undefined;
    });

    if (missing === undefined) {
      commit(slot);

      return;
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

  const needsFetch = (slot: SlotModel): boolean => {
    return slot.inputs.some((id) => {
      const entry = cache.get(id);

      return entry?.settled.kind !== "data" && entry?.fetch === undefined;
    });
  };

  // Whether React renders a component cleared during an Action again depends on how the Action
  // started, also after the Action ends (left out of the histories).
  const renderWaiting = (slot: SlotModel) => {
    if ((slot.clearedInAction || (split && slot.phase === "hidden")) && needsFetch(slot)) {
      leftOut = true;
    } else {
      renderSlot(slot);
    }
  };

  // React renders a component that waits in its fallback again when the root renders, so it starts
  // the fetches of its entries that have none.
  const renderRoot = () => {
    for (const slot of slots) {
      const asked = calls.length;
      const waiting = slot.phase === "hidden";

      if (slot.mounted && slot.phase !== "shown") {
        renderWaiting(slot);
      }

      if (waiting && calls.length > asked) {
        reach.add("a component in its fallback starts a fetch as the root renders");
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

      if (ready === undefined || leftOut) {
        break;
      }

      if ((ready.unknown || (split && ready.phase === "hidden")) && needsFetch(ready)) {
        leftOut = true;
        break;
      }

      renderSlot(ready);
    }
  };

  const invalidate = (id: Input): ModelCall | undefined => {
    const entry = cache.get(id);

    if (entry === undefined || (entry.settled.kind === "data" && entry.settled.removed === true)) {
      return undefined;
    }

    if (entry.settled.kind === "data") {
      entry.settled = { ...entry.settled, invalidated: true };
    }

    if (entry.observers.size > 0 || entry.fetch !== undefined) {
      return startFetch(id);
    }

    entry.mark = true;

    return undefined;
  };

  const writeTarget = (how: "set" | "remove" | "none", id: Input, data: Item) => {
    if (how === "set") {
      setData(id, data);
    } else if (how === "remove") {
      removeEntry(id);
    }
  };

  const dropEnded = (awaiting: Map<Input, ModelCall>) => {
    for (const [id, refetch] of awaiting) {
      if (!isRunning(refetch)) {
        reach.add("a refetch ends another that the mutation would await");
        awaiting.delete(id);
      }
    }
  };

  // After fn succeeds: updates, then invalidate, waiting for the refetches it must.
  const invalidateAfter = (mutation: MutationModel, data: number) => {
    const { step } = mutation;
    const written = new Set<Input>();

    if (step.updates === "remove") {
      const entry = cache.get(step.target);

      if (entry !== undefined && entry.observers.size > 0 && entry.settled.kind !== "data") {
        reach.add("updates removes an observed empty entry");
      }
    }

    if (step.updates !== "none") {
      writeTarget(step.updates, step.target, { id: step.target, value: data });
      written.add(step.target);
    }

    const targets = [...cache.keys()].filter((id) => {
      return mutation.holding && scopeOf(step).includes(id);
    });

    let scopes: readonly Input[] | undefined;

    const definition = step.via === "action" ? 0 : step.definition;

    if (definition >= 2) {
      scopes = step.invalidates === "none" ? [] : [...cache.keys()];
    }

    const waits = definition === 1 || definition === 3 ? [] : undefined;

    const found = [...(scopes ?? [...cache.keys()]), ...targets].filter((id) => {
      return cache.has(id);
    });

    // A written or removed entry is skipped; a target is refetched and awaited even outside the
    // scopes.
    const kindOf = (id: Input): "skip" | "invalidate" | "await" => {
      const entry = cache.get(id);

      if (entry?.settled.kind === "data" && entry.settled.removed === true) {
        return "skip";
      }

      if (written.has(id)) {
        return "skip";
      }

      if (targets.includes(id)) {
        if (scopes !== undefined && !scopes.includes(id)) {
          reach.add("a target outside invalidates is refetched");
        }

        if (scopes === undefined && infinite) {
          reach.add("a target with staleTime Infinity is refetched");
        }

        return "await";
      }

      if (scopes === undefined && infinite) {
        return "skip";
      }

      return waits === undefined ? "await" : "invalidate";
    };

    for (const id of new Set(found)) {
      const kind = kindOf(id);

      if (kind !== "skip") {
        const refetch = invalidate(id);

        if (kind === "await" && refetch !== undefined) {
          mutation.awaiting.set(id, refetch);
        }

        if (id !== step.target && refetch !== undefined) {
          writeTarget(step.otherRefetchWritesTarget, step.target, itemOf(step.target));
        }
      }
    }

    dropEnded(mutation.awaiting);
    mutation.keys = new Set(mutation.awaiting.keys());

    if (mutation.awaiting.size === 0) {
      end(mutation);
    } else {
      reach.add("a mutation waits for refetches");
      mutation.phase = "awaiting";
    }
  };

  const resultsOf = (
    slot: SlotModel,
    confirmed: readonly Item[],
    applies: (mutation: MutationModel) => boolean
  ): ResultView[] => {
    return slot.inputs.map((id, index) => {
      const old = confirmed[index] ?? { id, value: 0 };
      let data = old;

      for (const mutationIndex of slot.received.get(id) ?? []) {
        const mutation = mutations[mutationIndex];

        if (mutation !== undefined && mutation.clears === generation && applies(mutation)) {
          const next = apply(mutation.step, mutation.index, id, data);
          data = next === "throws" ? data : next;
        }
      }

      return { data, confirmed: old };
    });
  };

  const viewOf = (slot: SlotModel): View | undefined => {
    if (!slot.mounted) {
      return { status: "unmounted" };
    }

    const open = windowOpen();

    // A component with a prediction keeps its fallback after clear() until the Action ends, unless
    // React renders it outside a transition; when it shows again is React's to decide.
    if (open && (slot.unknown || recovered)) {
      return undefined;
    }

    if (slot.phase !== "shown") {
      return { status: "loading" };
    }

    const confirmed = open && slot.base !== undefined ? slot.base : latestOf(slot);

    const results = resultsOf(slot, confirmed, () => {
      return open;
    });

    if (
      results.some((result) => {
        return result.data !== result.confirmed;
      })
    ) {
      reach.add("a component shows a prediction");
    }

    return { status: "shown", results };
  };

  const viewsAfterSplitsOf = (slot: SlotModel): readonly (readonly ResultView[])[] => {
    const first = { base: slot.base ?? latestOf(slot), ended: new Set<number>() };

    return [first, ...slot.splits].flatMap(({ base: shown }, moment) => {
      return slot.splits.slice(Math.max(moment - 1, 0)).map(({ ended }) => {
        return resultsOf(slot, shown, ({ index }) => {
          return !ended.has(index);
        });
      });
    });
  };

  const callerOf = () => {
    if (!escalated) {
      return "alive";
    }

    return windowOpen() ? undefined : "escalated: escalation";
  };

  // A component whose renders are React's to decide starts its fetches when React decides.
  const askedOf = (id: Input) => {
    const undecided =
      windowOpen() &&
      (recovered ||
        slots.some((slot) => {
          return slot.mounted && slot.unknown && slot.inputs.includes(id);
        }));

    return undecided
      ? undefined
      : calls.filter((call) => {
          return call.input === id;
        }).length;
  };

  let reachAtStop: readonly string[] | undefined;

  const record = () => {
    if (reachAtStop !== undefined) {
      return;
    }

    steps.push({
      views: slots.map(viewOf),
      viewsAfterSplits: slots.map(viewsAfterSplitsOf),
      asked: [askedOf(1), askedOf(2)],
      outcomes: mutations.map((mutation) => {
        return mutation.phase === "done" ? mutation.outcome : "pending";
      }),
      caller: callerOf(),
      reports: cleared || recovered ? undefined : [...reports],
      action: windowOpen(),
      catchUp,
      atMount,
    });
    catchUp = [];
    atMount = undefined;

    if (recovered) {
      reachAtStop = [...reach];
    }
  };

  setData(1, itemOf(1));
  setData(2, itemOf(2));

  for (const slot of slots) {
    if (slot.config.mounted) {
      slot.mounted = true;
      renderSlot(slot);
    }
  }

  settle();
  record();

  const callMutation = (step: MutateStep) => {
    // The caller is gone once it escalated (left out of the histories).
    leftOut ||= escalated;
    const wasOpen = windowOpen();

    const queued =
      step.via === "action" &&
      mutations.some((candidate) => {
        return candidate.step.via === "action" && candidate.phase !== "done";
      });

    const mutation: MutationModel = {
      index: mutations.length,
      step,
      startOrder: mutations.length,
      clears: generation,
      phase: "queued",
      outcome: "pending",
      holding: false,
      keys: "all",
      awaiting: new Map(),
      opened: step.via === "transition" || step.via === "action",
      reported: false,
    };

    mutations.push(mutation);

    if (!wasOpen && windowOpen()) {
      openWindow();
    }

    if (queued) {
      reach.add("an action waits for the one before it");
    } else {
      start(mutation);
    }
  };

  const callMutationStep = (step: MutateStep) => {
    const mounted =
      step.via === "mounting"
        ? slots.find((slot) => {
            return !slot.mounted;
          })
        : undefined;

    if (mounted !== undefined) {
      toggle(mounted);
      atMount = { slot: mounted.index, view: viewOf(mounted) };
    }

    callMutation(step);
    const mutation = mutations.at(-1);

    if (
      mounted?.observing === true &&
      mutation !== undefined &&
      mounted.inputs.some((id) => {
        return holds(mutation, id);
      })
    ) {
      reach.add("a mutation starts in the commit that mounts a component it predicts");
    }
  };

  const settleMutation = (step: ActionOf<"settle">) => {
    const running = mutations.filter((mutation) => {
      return mutation.phase === "fn";
    });

    const mutation = step.which === "oldest" ? running[0] : running.at(-1);

    if (mutation === undefined) {
      return;
    }

    if (step.result === "failure") {
      reach.add(windowOpen() ? "fn fails during an Action" : "fn fails");
      mutation.outcome = "failure";
      end(mutation);

      return;
    }

    if (step.result === "escalation") {
      reach.add("a mutation escalates");
      escalated = true;
      mutation.outcome = "rejected";

      // React drops the actions queued behind one that throws (left out of the histories).
      leftOut ||= mutations.some((candidate) => {
        return candidate.phase === "queued";
      });
      end(mutation);

      // React recovers from the caller's throw by rendering every pending update at once: a
      // component with updates in a running Action may show its fallback, and the root may hold
      // every render until the Action ends.
      if (windowOpen()) {
        reach.add("a mutation escalates during an Action");
        recovered = true;
      }

      return;
    }

    server.set(mutation.step.target, (server.get(mutation.step.target) ?? 0) + mutation.step.by);
    mutation.outcome = "success";

    if (mutation.clears === generation) {
      invalidateAfter(mutation, server.get(mutation.step.target) ?? 0);
    } else {
      reach.add("a mutation from before clear() succeeds");
      end(mutation);
    }
  };

  const receiveAnswer = (step: ActionOf<"answer">): ModelCall | undefined => {
    const call = calls.find((candidate) => {
      return candidate.input === step.input && !candidate.answered;
    });

    if (call === undefined) {
      return undefined;
    }

    call.answered = true;
    const entry = cache.get(step.input);

    if (entry?.fetch !== call) {
      return undefined;
    }

    leftOut ||= entry.undecided;
    entry.fetch = undefined;

    if (step.result === "data") {
      if (entry.settled.kind === "data" && windowOpen()) {
        reach.add("a refetch ends while a mutation runs");
      }

      touch(step.input, itemOf(step.input));
      entry.settled = { kind: "data", data: itemOf(step.input) };
      entry.mark = false;
    } else if (entry.settled.kind === "data") {
      reach.add("a refetch fails");
    } else {
      entry.settled = { kind: "failed" };
      // A component that shows the entry renders and throws, also while useQueries still waits on
      // another of its entries (left out of the histories).
      leftOut ||= slots.some((slot) => {
        return slot.mounted && slot.inputs.includes(step.input);
      });
    }

    return call;
  };

  const answer = (step: ActionOf<"answer">) => {
    const call = receiveAnswer(step);

    if (call !== undefined) {
      endFetch(step.input, call);
    }
  };

  const rerender = (slot: SlotModel) => {
    if (slot.phase === "hidden") {
      if (needsFetch(slot)) {
        reach.add("a component in its fallback starts a fetch as it renders again");
      }

      renderWaiting(slot);
    } else if (slot.phase === "shown") {
      catchUp.push(slot.index);

      if (windowOpen()) {
        reach.add("a component renders again during an Action");
      }
    }
  };

  const reorder = (slot: SlotModel) => {
    // A component that never showed has no state to reorder.
    if (!slot.observing || slot.config.kind !== "queries") {
      return;
    }

    slot.inputs = slot.inputs.toReversed();

    if (slot.base !== undefined) {
      slot.base = slot.base.toReversed();
    }

    slot.splits = slot.splits.map((view) => {
      return { ...view, base: view.base.toReversed() };
    });

    if (slot.phase === "hidden") {
      slot.subscribedInOldOrder = !slot.subscribedInOldOrder;
      renderWaiting(slot);

      return;
    }

    fetchInvalidated(slot);
    catchUpOnReorder(slot);

    if (
      windowOpen() &&
      mutations.some((mutation) => {
        return mutation.phase === "awaiting";
      })
    ) {
      reach.add("a useQueries component reorders its entries while a mutation awaits refetches");
    }
  };

  const toggle = (slot: SlotModel) => {
    if (slot.mounted) {
      if (slot.observing) {
        for (const id of slot.inputs) {
          const entry = cache.get(id);
          leftOut ||= entry?.undecided === true;
          entry?.observers.delete(slot.index);
        }
      }

      slot.mounted = false;
      slot.observing = false;
      slot.phase = "pending";
      slot.inputs = inputsOf(slot.config);
      slot.waitingFor = [];
      slot.base = undefined;
      slot.received = new Map();
      slot.splits = [];
      slot.unknown = false;
      slot.clearedInAction = false;
      slot.subscribedInOldOrder = false;

      // A component that waits for an Action holds back the renders of the others until it is gone.
      catchUpAfterSplit();
    } else {
      slot.mounted = true;
      slot.phase = "pending";
      renderSlot(slot);
    }

    renderRoot();
  };

  const mountBeforeDelivery = (slot: SlotModel, id: Input, shownBefore: Map<SlotModel, Item[]>) => {
    if (
      slots.some((candidate) => {
        return candidate.phase === "hidden" && candidate.inputs.includes(id);
      })
    ) {
      reach.add(
        "a component in its fallback shows again as another mounts, before its data is delivered"
      );
    }

    stillShown = shownBefore;
    toggle(slot);
    stillShown = new Map();
    atMount = { slot: slot.index, view: viewOf(slot) };
  };

  const mountAsDataArrives = ({ input: id }: ActionOf<"mount as data arrives">) => {
    const slot = slots.find((candidate) => {
      return !candidate.mounted;
    });

    const predicted = mutations.some((mutation) => {
      return mutation.phase === "awaiting" && holds(mutation, id);
    });

    const shownBefore = new Map(
      slots.flatMap((candidate): [SlotModel, Item[]][] => {
        return candidate.phase === "shown" && candidate.inputs.includes(id)
          ? [[candidate, latestOf(candidate)]]
          : [];
      })
    );

    const before = dataOf(id)?.value;
    const call = receiveAnswer({ kind: "answer", input: id, result: "data" });

    if (call === undefined || dataOf(id)?.value === before) {
      if (call !== undefined) {
        endFetch(id, call);
      }

      if (slot !== undefined) {
        toggle(slot);
      }

      return;
    }

    release(id, call);

    if (slot !== undefined) {
      if (predicted && slot.inputs.includes(id)) {
        reach.add("a component mounts as the refetch of a prediction for it ends");
      }

      mountBeforeDelivery(slot, id, shownBefore);
    }

    endFetch(id, call);
  };

  const clear = () => {
    if (windowOpen()) {
      reach.add("clear() during an Action");
    }

    cleared = true;
    generation += 1;

    for (const mutation of mutations) {
      mutation.holding = false;
    }

    for (const id of cache.keys()) {
      cancel(id);
      const entry = cache.get(id);

      if (entry === undefined) {
        continue;
      }

      if (entry.observers.size === 0) {
        cache.delete(id);
      } else {
        entry.settled = { kind: "empty" };
        entry.mark = false;
      }
    }

    for (const slot of slots) {
      if (slot.mounted && slot.observing) {
        const again = windowOpen() && (slot.phase === "hidden" || slot.unknown);
        slot.unknown ||= windowOpen();
        slot.clearedInAction ||= windowOpen();
        renderSlot(slot);

        if (again) {
          reach.add("clear() runs again during an Action while a component waits");

          for (const id of slot.inputs) {
            build(id).undecided = true;
          }
        }
      }
    }
  };

  for (const step of history.actions) {
    switch (step.kind) {
      case "mutate": {
        callMutationStep(step);
        break;
      }

      case "settle": {
        settleMutation(step);
        break;
      }

      case "answer": {
        answer(step);
        break;
      }

      case "mount as data arrives": {
        mountAsDataArrives(step);
        break;
      }

      case "server edits": {
        server.set(step.input, (server.get(step.input) ?? 0) + 100);
        break;
      }

      case "invalidate": {
        invalidate(step.input);
        break;
      }

      case "rerender": {
        const slot = slots[step.slot];

        if (slot !== undefined) {
          rerender(slot);
        }

        break;
      }

      case "reorder": {
        const slot = slots[step.slot];

        if (slot !== undefined) {
          reorder(slot);
        }

        break;
      }

      case "toggle": {
        const slot = slots[step.slot];

        if (slot !== undefined) {
          toggle(slot);
        }

        break;
      }

      case "clear": {
        clear();
        break;
      }

      default: {
        break;
      }
    }

    splitAtStepEnd();
    settle();
    record();
  }

  return { steps, reach: reachAtStop ?? [...reach], leftOut, escalated };
}

const histories: fc.Arbitrary<History> = generated.filter((history) => {
  return !model(history).leftOut;
});

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

interface Call {
  readonly input: Input;
  readonly resolve: (item: Item) => void;
  readonly reject: (error: Error) => void;
  answered: boolean;
}

interface Sent {
  readonly resolve: (value: number) => void;
  readonly reject: (error: Error) => void;
}

interface RenderEvent {
  readonly slot: number;
  readonly kind: "render" | "fallback";
  readonly resultCode: string;
  readonly objectCodes: readonly string[];
}

interface Recorder {
  readonly commit: (slot: number, result: WeakKey, results: readonly QueryResult<Item>[]) => void;
  readonly loading: (slot: number) => void;
  readonly settled: (index: number, result: MutationResult<number, Error> | null) => void;
  readonly rejected: (index: number) => void;
  readonly escalated: (error: unknown) => void;
}

interface RerendersRef {
  readonly current: (() => void)[];
}

interface MutationInput {
  readonly index: number;
  readonly target: Input;
  readonly invalidates: "none" | "named";
  readonly updates: "set" | "remove" | "none";
  readonly otherRefetchWritesTarget: "set" | "remove" | "none";
}

type Mutate = ReturnType<typeof useMutation<MutationInput, number, Error>>["mutate"];

type Dispatch = (payload: {
  readonly input: MutationInput;
  readonly optimistic?: (context: { readonly set: QueryClient["set"] }) => void;
}) => void;

interface CallerHandle {
  current:
    | {
        readonly mutates: readonly Mutate[];
        readonly startTransition: (action: () => Promise<void> | void) => void;
        readonly dispatch: Dispatch;
      }
    | undefined;
}

type Entry = QueryEntry<Item, Input>;

function SingleView({
  slot,
  entry,
  recorder,
  rerendersRef,
}: {
  readonly slot: number;
  readonly entry: Entry;
  readonly recorder: Recorder;
  readonly rerendersRef: RerendersRef;
}): ReactNode {
  const [, setRenders] = useState(0);
  const result = useQuery(entry);

  useLayoutEffect(() => {
    rerendersRef.current[slot] = () => {
      setRenders((renders) => {
        return renders + 1;
      });
    };

    recorder.commit(slot, result, [result]);
  });

  return null;
}

const Single = memo(SingleView);

function PairView({
  slot,
  entries,
  recorder,
  rerendersRef,
  reordersRef,
}: {
  readonly slot: number;
  readonly entries: readonly [QueryEntry<Item, Input>, QueryEntry<Item, Input>];
  readonly recorder: Recorder;
  readonly rerendersRef: RerendersRef;
  readonly reordersRef: RerendersRef;
}): ReactNode {
  const [, setRenders] = useState(0);
  const [reversed, setReversed] = useState(false);
  const ordered = reversed ? ([entries[1], entries[0]] as const) : entries;
  const results = useQueries(ordered);

  useLayoutEffect(() => {
    rerendersRef.current[slot] = () => {
      setRenders((renders) => {
        return renders + 1;
      });
    };

    reordersRef.current[slot] = () => {
      setReversed((current) => {
        return !current;
      });
    };

    recorder.commit(slot, results, results);
  });

  return null;
}

const Pair = memo(PairView);

function Escalated({
  error,
  recorder,
}: {
  readonly error: unknown;
  readonly recorder: Recorder;
}): ReactNode {
  useLayoutEffect(() => {
    recorder.escalated(error);
  });

  return null;
}

interface CallRef {
  current: (() => void) | undefined;
}

function LayoutCall({ callRef }: { readonly callRef: CallRef }): ReactNode {
  useLayoutEffect(() => {
    const call = callRef.current;
    callRef.current = undefined;
    call?.();
  });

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

type Definition = ReturnType<typeof defineMutation<MutationInput, Promise<number>, Error>>;

function Caller({
  mutations,
  callerRef,
  recorder,
}: {
  readonly mutations: readonly [Definition, Definition, Definition, Definition];
  readonly callerRef: CallerHandle;
  readonly recorder: Recorder;
}): ReactNode {
  const [first, second, third, fourth] = mutations;
  const [, startTransition] = useTransition();
  const { mutate: zero, action: runAction } = useMutation(first);
  const { mutate: one } = useMutation(second);
  const { mutate: two } = useMutation(third);
  const { mutate: three } = useMutation(fourth);

  const [, dispatch] = useActionState(
    async (previous: MutationResult<number, Error> | null, payload: Parameters<Dispatch>[0]) => {
      try {
        const result = await runAction(previous, payload);
        recorder.settled(payload.input.index, result);

        return result;
      } catch {
        recorder.rejected(payload.input.index);

        return previous;
      }
    },
    null
  );

  useLayoutEffect(() => {
    callerRef.current = { mutates: [zero, one, two, three], startTransition, dispatch };
  });

  return null;
}

async function flushMicrotasks(times = 40): Promise<void> {
  if (times > 0) {
    await Promise.resolve();
    await flushMicrotasks(times - 1);
  }
}

async function whenChangedOrSettled(
  read: () => unknown,
  then: () => void,
  times = 40
): Promise<void> {
  const before = read();

  const poll = async (left: number): Promise<void> => {
    await Promise.resolve();

    if (left === 0 || read() !== before) {
      then();
    } else {
      await poll(left - 1);
    }
  };

  await poll(times);
}

async function settleReact(): Promise<void> {
  await act(async () => {
    await flushMicrotasks();
  });
}

function toError(error: unknown): Error {
  if (error instanceof Error && error.message === "escalation") {
    throw error;
  }

  return error instanceof Error ? error : new Error(String(error));
}

interface ItemOptions {
  readonly fn: (id: Input, context: QueryContext) => Promise<Item>;
  staleTime?: number;
}

interface MutateCall {
  readonly input: MutationInput;
  optimistic?: (context: { readonly set: QueryClient["set"] }) => void;
}

let runs = 0;

async function render(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  reports: unknown[]
): Promise<void> {
  runs += 1;
  const calls: Call[] = [];
  const sent: (Sent | undefined)[] = [];
  const settled: boolean[] = [];
  const outcomes: Outcome[] = [];

  const server = new Map<Input, number>([
    [1, 10],
    [2, 20],
  ]);

  const itemOf = (id: Input): Item => {
    return { id, value: server.get(id) ?? 0 };
  };

  let refetchingMutation: MutationInput | undefined;

  const item: ItemOptions = {
    fn: async (id, { client: { set, remove } }) => {
      const { promise, resolve, reject } = Promise.withResolvers<Item>();
      calls.push({ input: id, resolve, reject, answered: false });

      if (refetchingMutation !== undefined && refetchingMutation.target !== id) {
        const { target, otherRefetchWritesTarget } = refetchingMutation;

        if (otherRefetchWritesTarget === "set") {
          set(items.item(target), itemOf(target));
        } else if (otherRefetchWritesTarget === "remove") {
          remove(items.item(target));
        }
      }

      return await promise;
    },
  };

  if (history.definitionStaleTime !== "absent") {
    item.staleTime = history.definitionStaleTime;
  }

  const items = defineQueries(`oracle-optimistic-${runs}`, { item });

  const fn = async (mutationInput: MutationInput) => {
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    sent[mutationInput.index] = { resolve, reject };

    return await promise;
  };

  const updates = ({
    input: mutationInput,
    data,
    set,
    remove,
  }: {
    readonly input: MutationInput;
    readonly data: number;
    readonly set: QueryClient["set"];
    readonly remove: QueryClient["remove"];
  }) => {
    if (mutationInput.updates === "set") {
      set(items.item(mutationInput.target), { id: mutationInput.target, value: data });
    } else if (mutationInput.updates === "remove") {
      remove(items.item(mutationInput.target));
    }

    refetchingMutation = mutationInput;

    queueMicrotask(() => {
      refetchingMutation = undefined;
    });
  };

  const invalidates = ({ input: mutationInput }: { readonly input: MutationInput }) => {
    return mutationInput.invalidates === "none" ? [] : [items.item];
  };

  const mutations = [
    defineMutation<MutationInput, Promise<number>, Error>({ fn, updates, toError }),
    defineMutation<MutationInput, Promise<number>, Error>({ fn, updates, toError, awaits: [] }),
    defineMutation<MutationInput, Promise<number>, Error>({ fn, updates, toError, invalidates }),
    defineMutation<MutationInput, Promise<number>, Error>({
      fn,
      updates,
      toError,
      invalidates,
      awaits: [],
    }),
  ] as const;

  const client: QueryClient = createTestClient();
  const latest = new Map<number, View>();
  let callerStatus = "alive";
  let commits: { readonly slot: number; readonly results: readonly ResultView[] }[] = [];
  let events: RenderEvent[] = [];
  const rerendersRef: RerendersRef = { current: [] };
  const reordersRef: RerendersRef = { current: [] };
  const codes = new WeakMap<WeakKey, string>();
  let nextCode = 0;

  const codeOf = (value: WeakKey): string => {
    const known = codes.get(value);

    if (known !== undefined) {
      return known;
    }

    const code = `#${String(nextCode)}`;
    nextCode += 1;
    codes.set(value, code);

    return code;
  };

  const recorder: Recorder = {
    commit: (slot, shown, results) => {
      const views = results.map(({ data, confirmed }) => {
        return { data: structuredClone(data), confirmed: structuredClone(confirmed) };
      });

      latest.set(slot, { status: "shown", results: views });
      commits.push({ slot, results: views });

      events.push({
        slot,
        kind: "render",
        resultCode: codeOf(shown),
        objectCodes: results.flatMap(({ data, confirmed }) => {
          return [codeOf(data), codeOf(confirmed)];
        }),
      });
    },
    loading: (slot) => {
      latest.set(slot, { status: "loading" });
      events.push({ slot, kind: "fallback", resultCode: "", objectCodes: [] });
    },
    settled: (index, result) => {
      outcomes[index] = result?.success === true ? "success" : "failure";
    },
    rejected: (index) => {
      outcomes[index] = "rejected";
    },
    escalated: (error) => {
      callerStatus = `escalated: ${error instanceof Error ? error.message : String(error)}`;
    },
  };

  // One element per component, made once: a render of the root does not render it again.
  const contents = history.slots.map((config, slot) => {
    return config.kind === "queries" ? (
      <Pair
        key={slot}
        slot={slot}
        entries={[items.item(1), items.item(2)]}
        recorder={recorder}
        rerendersRef={rerendersRef}
        reordersRef={reordersRef}
      />
    ) : (
      <Single
        key={slot}
        slot={slot}
        entry={items.item(config.input)}
        recorder={recorder}
        rerendersRef={rerendersRef}
      />
    );
  });

  const mounted = history.slots.map((config) => {
    return config.mounted;
  });

  const callerRef: CallerHandle = { current: undefined };

  const caller = (
    <ErrorBoundary
      fallbackRender={({ error }) => {
        return <Escalated error={error} recorder={recorder} />;
      }}
    >
      <Caller mutations={mutations} callerRef={callerRef} recorder={recorder} />
    </ErrorBoundary>
  );

  const layoutCall: CallRef = { current: undefined };

  const tree = () => {
    const app = (
      <QueryProvider client={client}>
        {contents.map((content, slot) => {
          return mounted[slot] === true ? (
            <ErrorBoundary
              key={slot}
              fallbackRender={() => {
                return null;
              }}
            >
              <Suspense fallback={<Loading slot={slot} recorder={recorder} />}>{content}</Suspense>
            </ErrorBoundary>
          ) : null;
        })}
        {caller}
        <LayoutCall callRef={layoutCall} />
      </QueryProvider>
    );

    return history.strict ? <StrictMode>{app}</StrictMode> : app;
  };

  const container = document.createElement("div");
  document.body.append(container);
  let root: Root | undefined;

  const show = () => {
    observe("step", {
      views: history.slots.map((_, slot) => {
        return mounted[slot] === true
          ? (latest.get(slot) ?? { status: "nothing" })
          : { status: "unmounted" };
      }),
      asked: [1, 2].map((id) => {
        return calls.filter((call) => {
          return call.input === id;
        }).length;
      }),
      outcomes: [...outcomes],
      caller: callerStatus,
      reports: reports.map((error) => {
        return error instanceof Error ? error.message : String(error);
      }),
      commits,
      events,
    });
    commits = [];
    events = [];
  };

  const record = (index: number) => {
    return (result: MutationResult<number, Error>) => {
      outcomes[index] = result.success ? "success" : "failure";
    };
  };

  try {
    client.set(items.item(1), itemOf(1));
    client.set(items.item(2), itemOf(2));
    root = createRoot(container, { onCaughtError: () => {} });
    const created = root;

    await act(async () => {
      created.render(tree());
      await flushMicrotasks();
    });
    await settleReact();
    show();

    const callMutation = (step: MutateStep) => {
      const handle = callerRef.current;
      const index = outcomes.length;
      outcomes.push("pending");
      settled.push(false);
      const mutateWith = handle?.mutates[step.via === "action" ? 0 : step.definition];

      if (handle === undefined || mutateWith === undefined) {
        return;
      }

      const target = items.item(step.target);
      const { by } = step;

      const optimistic = ({ set }: { readonly set: QueryClient["set"] }) => {
        if (step.optimistic === "definition") {
          set(items.item, (old, { input: id }) => {
            return id === step.target ? { ...old, value: old.value + by } : old;
          });
        } else if (step.optimistic === "value") {
          set(target, { id: step.target, value: 1000 + index });
        } else if (step.optimistic === "throwing updater") {
          set(target, () => {
            throw new Error(`updater ${index}`);
          });
        } else {
          set(target, (old, { input: id }) => {
            return id === step.target ? { ...old, value: old.value + by } : old;
          });

          if (step.optimistic === "throwing optimistic") {
            throw new Error(`optimistic ${index}`);
          }
        }
      };

      const call: MutateCall = {
        input: {
          index,
          target: step.target,
          invalidates: step.invalidates,
          updates: step.updates,
          otherRefetchWritesTarget: step.otherRefetchWritesTarget,
        },
      };

      if (step.optimistic !== "none") {
        call.optimistic = optimistic;
      }

      const run = async () => {
        try {
          record(index)(await mutateWith(call));
        } catch {
          outcomes[index] = "rejected";
        }
      };

      const mounting =
        step.via === "mounting"
          ? [0, 1].find((slot) => {
              return mounted[slot] !== true;
            })
          : undefined;

      if (step.via === "action") {
        handle.startTransition(() => {
          handle.dispatch(call);
        });
      } else if (step.via === "transition") {
        handle.startTransition(run);
      } else if (mounting === undefined) {
        void run();
      } else {
        mounted[mounting] = true;
        layoutCall.current = () => {
          void run();
        };

        created.render(tree());
      }
    };

    const settleCall = (step: ActionOf<"settle">) => {
      const running = sent.flatMap((pending, index) => {
        return pending !== undefined && settled[index] !== true ? [index] : [];
      });

      const index = step.which === "oldest" ? running[0] : running.at(-1);
      const pending = index === undefined ? undefined : sent[index];

      if (index === undefined || pending === undefined) {
        return;
      }

      settled[index] = true;

      const mutation = history.actions.filter((candidate): candidate is MutateStep => {
        return candidate.kind === "mutate";
      })[index];

      if (step.result === "failure") {
        pending.reject(new Error(`mutation ${index} failed`));
      } else if (step.result === "escalation") {
        pending.reject(new Error("escalation"));
      } else if (mutation !== undefined) {
        server.set(mutation.target, (server.get(mutation.target) ?? 0) + mutation.by);
        pending.resolve(server.get(mutation.target) ?? 0);
      }
    };

    const answerCall = (step: ActionOf<"answer">) => {
      const call = calls.find((candidate) => {
        return candidate.input === step.input && !candidate.answered;
      });

      if (call === undefined) {
        return;
      }

      call.answered = true;

      if (step.result === "data") {
        call.resolve(itemOf(step.input));
      } else {
        call.reject(new Error(`fetch of ${step.input} failed`));
      }
    };

    const toggle = (slot: number) => {
      mounted[slot] = mounted[slot] !== true;

      if (!mounted[slot]) {
        latest.delete(slot);
      }

      created.render(tree());
    };

    const mountAsDataArrives = async ({ input: id }: ActionOf<"mount as data arrives">) => {
      const arrived = whenChangedOrSettled(
        () => {
          return client.get(items.item(id));
        },
        () => {
          const slot = mounted.indexOf(false);

          if (slot !== -1) {
            flushSync(() => {
              toggle(slot);
            });
          }
        }
      );

      answerCall({ kind: "answer", input: id, result: "data" });
      await arrived;
    };

    await inOrder(history.actions.values(), async (step) => {
      await act(async () => {
        switch (step.kind) {
          case "mutate": {
            callMutation(step);
            break;
          }

          case "settle": {
            settleCall(step);
            break;
          }

          case "answer": {
            answerCall(step);
            break;
          }

          case "mount as data arrives": {
            await mountAsDataArrives(step);
            break;
          }

          case "server edits": {
            server.set(step.input, (server.get(step.input) ?? 0) + 100);
            break;
          }

          case "invalidate": {
            void client.invalidate(items.item(step.input));
            break;
          }

          case "rerender": {
            if (mounted[step.slot] === true) {
              rerendersRef.current[step.slot]?.();
            }

            break;
          }

          case "reorder": {
            if (mounted[step.slot] === true) {
              reordersRef.current[step.slot]?.();
            }

            break;
          }

          case "toggle": {
            toggle(step.slot);
            break;
          }

          case "clear": {
            client.clear();
            break;
          }

          default: {
            break;
          }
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

    // Every Action must end: React ties all pending Actions together, so one left running would
    // hold back the next run's. Ending a call starts the action queued behind it, so repeat.
    const endAll = async (rounds: number): Promise<void> => {
      const open = sent.flatMap((pending, index) => {
        return pending !== undefined && settled[index] !== true ? [index] : [];
      });

      for (const index of open) {
        settled[index] = true;
        sent[index]?.reject(new Error("the run ended"));
      }

      const unanswered = calls.filter((call) => {
        return !call.answered;
      });

      for (const call of unanswered) {
        call.answered = true;
        call.reject(new Error("the run ended"));
      }

      await act(async () => {
        await flushMicrotasks();
      });

      if (open.length + unanswered.length > 0 && rounds > 0) {
        await endAll(rounds - 1);
      }
    };

    await endAll(20);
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
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const restoreReact = isolateReact();
  const reports: unknown[] = [];
  vi.stubGlobal("reportError", (reported: unknown) => {
    reports.push(reported);
  });

  try {
    await render(history, observe, reports);
  } catch (error) {
    observe("crash", String(error));
  } finally {
    restoreReact();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}

const PREDICTED = "predicted";
const SETTLED = "settled";
const REFETCHES = "refetches";
const REPORTS = "reports";
const RENDERS = "renders";

interface ObservedView {
  readonly status: string;
  readonly results?: readonly ResultView[];
}

interface ObservedStep {
  readonly views: readonly ObservedView[];
  readonly asked: readonly number[];
  readonly outcomes: readonly Outcome[];
  readonly caller: string;
  readonly reports: readonly string[];
  readonly commits: readonly { readonly slot: number; readonly results: readonly ResultView[] }[];
  readonly events: readonly RenderEvent[];
}

function isObservedStep(value: unknown): value is ObservedStep {
  return typeof value === "object" && value !== null;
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

function matches(
  law: string,
  actual: unknown,
  allowed: readonly (readonly ResultView[])[] | undefined
): boolean {
  return (allowed ?? []).some((results) => {
    return differs("step", law, actual, results, "") === undefined;
  });
}

// While an Action runs through a whole step, every commit of a component shows what it owes.
function checkCommits(
  law: string,
  actual: readonly ObservedStep[],
  expected: Expected
): Verdict | undefined {
  for (const [index, owed] of expected.steps.entries()) {
    if (!owed.action || expected.steps[index - 1]?.action !== true) {
      continue;
    }

    let { atMount } = owed;

    for (const commit of actual[index]?.commits ?? []) {
      const mountView = atMount?.slot === commit.slot ? atMount.view : undefined;

      if (
        mountView?.status === "shown" &&
        differs("step", law, commit.results, mountView.results, "") === undefined
      ) {
        continue;
      }

      if (atMount?.slot === commit.slot) {
        atMount = undefined;
      }

      const view = owed.views[commit.slot];

      if (view?.status === "shown" && view.results !== undefined) {
        const verdict = differs(
          "step",
          law,
          commit.results,
          view.results,
          `a commit of component ${commit.slot} ${where(index)}`
        );

        if (
          verdict !== undefined &&
          !matches(law, commit.results, owed.viewsAfterSplits[commit.slot])
        ) {
          return verdict;
        }
      }
    }
  }

  return undefined;
}

// In a step that starts and ends with no Action running, every commit of a component shows its data
// with no updater.
function checkSettledCommits(
  law: string,
  actual: readonly ObservedStep[],
  expected: Expected
): Verdict | undefined {
  for (const [index, owed] of expected.steps.entries()) {
    if (owed.action || expected.steps[index - 1]?.action === true) {
      continue;
    }

    for (const commit of actual[index]?.commits ?? []) {
      for (const { data, confirmed } of commit.results) {
        const verdict = differs(
          "step",
          law,
          data,
          confirmed,
          `the data of a commit of component ${commit.slot} ${where(index)}`
        );

        if (verdict !== undefined) {
          return verdict;
        }
      }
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

    const actual = stepsOf(observations);

    const commit = during
      ? checkCommits(law, actual, expected)
      : checkSettledCommits(law, actual, expected);

    if (commit !== undefined) {
      return commit;
    }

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
        const statusOnly = view.status === "shown" && view.results === undefined;

        const verdict = differs(
          "step",
          law,
          statusOnly ? { status: seen?.status } : seen,
          statusOnly ? { status: "shown" } : view,
          `component ${slot} ${where(index)}`
        );

        if (verdict !== undefined && !matches(law, seen?.results, owed.viewsAfterSplits[slot])) {
          return verdict;
        }
      }
    }

    return pass;
  };
}

function checkRefetches(
  _: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const crash = crashed(observations, REFETCHES);

  if (crash !== undefined) {
    return crash;
  }

  const actual = stepsOf(observations);

  for (const [index, owed] of expected.steps.entries()) {
    const verdict =
      differs(
        "step",
        REFETCHES,
        actual[index]?.asked.map((count, position) => {
          return owed.asked[position] === undefined ? undefined : count;
        }),
        owed.asked,
        `fetches of entries 1 and 2 ${where(index)}`
      ) ??
      differs(
        "step",
        REFETCHES,
        actual[index]?.outcomes,
        owed.outcomes,
        `the mutations' promises ${where(index)}`
      ) ??
      (owed.caller === undefined
        ? undefined
        : differs(
            "step",
            REFETCHES,
            actual[index]?.caller,
            owed.caller,
            `the caller ${where(index)}`
          ));

    if (verdict !== undefined) {
      return verdict;
    }
  }

  if (expected.escalated) {
    for (const [index, step] of actual.entries()) {
      if (index < expected.steps.length) {
        continue;
      }

      if (
        step.outcomes.every((outcome) => {
          return outcome !== "pending";
        })
      ) {
        const verdict = differs(
          "step",
          REFETCHES,
          step.caller,
          "escalated: escalation",
          `the caller ${where(index)}`
        );

        if (verdict !== undefined) {
          return verdict;
        }
      }
    }
  }

  return pass;
}

function checkReports(
  _: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const crash = crashed(observations, REPORTS);

  if (crash !== undefined) {
    return crash;
  }

  const actual = stepsOf(observations);

  for (const [index, owed] of expected.steps.entries()) {
    if (owed.reports === undefined) {
      continue;
    }

    const verdict = differs(
      "step",
      REPORTS,
      actual[index]?.reports,
      owed.reports,
      `errors reported ${where(index)}`
    );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  return pass;
}

interface Committed {
  readonly resultCode: string;
  readonly objectCodes: string;
  fallback: boolean;
}

// Walks each component's commits and rejects one with the same objects as its last commit, unless
// its fallback came between or the model allows it once in that step. A component the step does
// not owe starts over.
function checkRenders(
  _: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const crash = crashed(observations, RENDERS);

  if (crash !== undefined) {
    return crash;
  }

  const last = new Map<number, Committed>();

  for (const [index, step] of stepsOf(observations).entries()) {
    const owed = expected.steps[index];
    const catchUp = [...(owed?.catchUp ?? [])];

    const checked = (slot: number) => {
      return owed?.views[slot]?.status === "shown";
    };

    for (const event of step.events) {
      const previous = last.get(event.slot);

      if (!checked(event.slot)) {
        last.delete(event.slot);
        continue;
      }

      if (event.kind === "fallback") {
        if (previous !== undefined) {
          previous.fallback = true;
        }

        continue;
      }

      if (previous?.resultCode === event.resultCode) {
        continue;
      }

      const objectCodes = event.objectCodes.join(" ");

      if (previous !== undefined && !previous.fallback && previous.objectCodes === objectCodes) {
        const position = catchUp.indexOf(event.slot);

        if (position === -1) {
          return violation(
            "step",
            `component ${event.slot} rendered ${where(index)} with nothing changed`,
            RENDERS,
            {
              actual: { slot: event.slot, objectCodes },
              expected: { slot: event.slot, objectCodes: "a changed value" },
            }
          );
        }

        catchUp.splice(position, 1);
      }

      last.set(event.slot, { resultCode: event.resultCode, objectCodes, fallback: false });
    }

    for (const slot of last.keys()) {
      if (!checked(slot)) {
        last.delete(slot);
      }
    }
  }

  return pass;
}

const STATES = [
  "a component shows a prediction",
  "a component receives updaters as it mounts",
  "a component receives updaters as it shows again",
  "a component mounts during an Action",
  "a mutation waits for refetches",
  "a target outside invalidates is refetched",
  "a target with staleTime Infinity is refetched",
  "a refetch fails",
  "a refetch ends while a mutation runs",
  "fn fails during an Action",
  "fn fails",
  "an updater throws",
  "optimistic throws",
  "clear() during an Action",
  "a mutation from before clear() succeeds",
  "invalidated data is fetched on mount",
  "a queued action starts",
  "an action waits for the one before it",
  "a component renders again during an Action",
  "a mutation escalates",
  "a mutation escalates during an Action",
  "updates removes an observed empty entry",
  "a mutation starts while a component it predicts waits for data",
  "a mutation a component received ends while another Action runs",
  "a mutation starts in the commit that mounts a component it predicts",
  "a component in its fallback starts a fetch as the root renders",
  "a useQueries component reorders its entries while a mutation awaits refetches",
  "a component in its fallback starts a fetch as it renders again",
  "a useQueries component shows again after it reordered its entries in its fallback",
  "clear() runs again during an Action while a component waits",
  "a component mounts as the refetch of a prediction for it ends",
  "a refetch ends another that the mutation would await",
  "a component in its fallback shows again as another mounts, before its data is delivered",
  "a queued action starts while no other Action runs",
  "a queued action ends while an Action that started after it runs",
  "in StrictMode, invalidated data is fetched as a component shows again",
] as const;

const slot = (overrides: Partial<SlotConfig> = {}): SlotConfig => {
  return { kind: "query", input: 1, mounted: true, ...overrides };
};

const base: History = {
  strict: false,
  definitionStaleTime: "absent",
  slots: [slot(), slot({ input: 2 })],
  actions: [],
};

const mutateStep = (overrides: Partial<MutateStep> = {}): MutateStep => {
  return {
    kind: "mutate",
    target: 1,
    by: 1,
    definition: 0,
    invalidates: "none",
    updates: "none",
    otherRefetchWritesTarget: "none",
    optimistic: "entry",
    via: "transition",
    ...overrides,
  };
};

const succeed = { kind: "settle", which: "oldest", result: "success" } as const;

const answer = (id: Input, result: "data" | "failure" = "data"): Action => {
  return { kind: "answer", input: id, result };
};

const constructed = [
  {
    name: "a queued action ends while an Action that started after it runs, with a prediction before both",
    enters: ["a queued action ends while an Action that started after it runs"],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        actions: [
          mutateStep({ via: "action", by: 5, updates: "set" }),
          mutateStep({ via: "action", optimistic: "none" }),
          succeed,
          mutateStep({ target: 2, via: "direct" }),
          succeed,
          succeed,
          answer(2),
        ],
      };
    },
  },
  {
    name: "a queued action ends while an Action that started after it runs, with an updater that throws before both",
    enters: ["a queued action ends while an Action that started after it runs"],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        actions: [
          mutateStep({ via: "action", optimistic: "throwing updater", updates: "remove" }),
          mutateStep({ via: "action", optimistic: "none" }),
          succeed,
          mutateStep({ target: 2, via: "direct" }),
          succeed,
          succeed,
          answer(2),
        ],
      };
    },
  },
  {
    name: "the second of three queued actions predicts a value and fails, then the third starts",
    enters: ["a queued action starts while no other Action runs"],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        actions: [
          mutateStep({ via: "action", optimistic: "none" }),
          mutateStep({ via: "action" }),
          mutateStep({ via: "action", optimistic: "none" }),
          { kind: "settle", which: "oldest", result: "failure" },
          { kind: "settle", which: "oldest", result: "failure" },
          succeed,
        ],
      };
    },
  },
  {
    name: "the first of three queued actions predicts a value and fails, and the second writes the entry",
    enters: ["a queued action starts while no other Action runs"],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        actions: [
          mutateStep({ via: "action" }),
          mutateStep({ via: "action", optimistic: "none", updates: "set" }),
          mutateStep({ via: "action", optimistic: "none" }),
          { kind: "settle", which: "oldest", result: "failure" },
          succeed,
          succeed,
        ],
      };
    },
  },
  {
    name: "the first of three queued actions predicts a value and fails, and a component reads its entry again after the entry was written and removed",
    enters: ["a queued action starts while no other Action runs"],
    build: (): History => {
      const direct = { via: "direct", optimistic: "none", definition: 1 } as const;

      return {
        ...base,
        definitionStaleTime: Infinity,
        slots: [slot({ mounted: false }), slot({ kind: "queries" })],
        actions: [
          mutateStep({ via: "action" }),
          mutateStep({ via: "action", optimistic: "none" }),
          mutateStep({ via: "action", optimistic: "none" }),
          { kind: "settle", which: "oldest", result: "failure" },
          mutateStep({ ...direct, updates: "set" }),
          { kind: "settle", which: "newest", result: "success" },
          mutateStep({ ...direct, updates: "remove" }),
          { kind: "settle", which: "newest", result: "success" },
          { kind: "reorder", slot: 1 },
          succeed,
          succeed,
        ],
      };
    },
  },
  {
    name: "a component unmounts after a queued action ended, while a prediction it received still runs",
    enters: ["a queued action starts while no other Action runs"],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        actions: [
          mutateStep({ via: "action", optimistic: "definition" }),
          mutateStep({ via: "action", optimistic: "none" }),
          { kind: "settle", which: "oldest", result: "failure" },
          mutateStep({ via: "direct" }),
          succeed,
          { kind: "toggle", slot: 0 },
        ],
      };
    },
  },
  {
    name: "a component in its fallback shows again as another mounts, and a refetch then brings the same data",
    enters: [
      "a component in its fallback shows again as another mounts, before its data is delivered",
    ],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        slots: [slot({ mounted: false }), slot()],
        actions: [
          { kind: "clear" },
          { kind: "mount as data arrives", input: 1 },
          { kind: "invalidate", input: 1 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "the second of three queued actions has an updater that throws, and fails, then the third starts",
    enters: ["a queued action starts while no other Action runs"],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        actions: [
          mutateStep({ via: "action", optimistic: "none" }),
          mutateStep({ via: "action", optimistic: "throwing updater" }),
          mutateStep({ via: "action", optimistic: "none" }),
          { kind: "settle", which: "oldest", result: "failure" },
          { kind: "settle", which: "oldest", result: "failure" },
          succeed,
        ],
      };
    },
  },
  {
    name: "a mutation invalidates entries in the order they entered the cache, and a refetch removes another",
    enters: ["a mutation waits for refetches"],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ input: 2 })],
        actions: [
          { kind: "clear" },
          mutateStep({
            via: "mounting",
            definition: 2,
            invalidates: "named",
            optimistic: "none",
            otherRefetchWritesTarget: "remove",
          }),
          succeed,
          answer(2),
          answer(2),
        ],
      };
    },
  },
  {
    name: "in StrictMode, a useQueries component shows again after the refetch of one of its entries failed",
    enters: ["in StrictMode, invalidated data is fetched as a component shows again"],
    build: (): History => {
      return {
        ...base,
        strict: true,
        slots: [slot(), slot({ kind: "queries" })],
        actions: [
          { kind: "clear" },
          answer(1),
          { kind: "invalidate", input: 1 },
          answer(1, "failure"),
          answer(2),
          answer(1),
        ],
      };
    },
  },
  {
    name: "a component in its fallback shows again as another mounts, before its data is delivered",
    enters: [
      "a component in its fallback shows again as another mounts, before its data is delivered",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          { kind: "clear" },
          { kind: "mount as data arrives", input: 1 },
          { kind: "server edits", input: 1 },
          { kind: "invalidate", input: 1 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "a component mounts while the refetch a mutation awaits, started again, still runs",
    enters: ["a mutation waits for refetches", "a component receives updaters as it mounts"],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          mutateStep(),
          succeed,
          { kind: "invalidate", input: 1 },
          { kind: "toggle", slot: 1 },
          answer(1),
        ],
      };
    },
  },
  {
    name: "a refetch writes a predicted entry whose own refetch runs, then a component mounts",
    enters: ["a refetch ends another that the mutation would await"],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ kind: "queries" })],
        actions: [
          mutateStep({ otherRefetchWritesTarget: "set" }),
          succeed,
          { kind: "toggle", slot: 0 },
          answer(2),
        ],
      };
    },
  },
  {
    name: "a refetch removes a predicted entry no component shows whose own refetch runs",
    enters: ["a refetch ends another that the mutation would await"],
    build: (): History => {
      return {
        ...base,
        actions: [
          { kind: "invalidate", input: 1 },
          { kind: "toggle", slot: 0 },
          mutateStep({ otherRefetchWritesTarget: "remove" }),
          succeed,
          answer(2),
        ],
      };
    },
  },
  {
    name: "a component mounts as the refetch of a prediction for it ends, while the mutation awaits another",
    enters: ["a component mounts as the refetch of a prediction for it ends"],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ kind: "queries" })],
        actions: [
          mutateStep({ invalidates: "named" }),
          succeed,
          { kind: "mount as data arrives", input: 1 },
          { kind: "rerender", slot: 0 },
          answer(2),
        ],
      };
    },
  },
  {
    name: "a component mounts as the refetch of a prediction for it ends, while another Action runs",
    enters: ["a component mounts as the refetch of a prediction for it ends"],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ kind: "queries", mounted: false })],
        actions: [
          mutateStep(),
          mutateStep({ target: 2, by: 5 }),
          succeed,
          { kind: "mount as data arrives", input: 1 },
          succeed,
          answer(2),
        ],
      };
    },
  },
  {
    name: "a useQueries component reorders its entries while a mutation awaits another entry's refetch",
    enters: ["a useQueries component reorders its entries while a mutation awaits refetches"],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ kind: "queries" })],
        actions: [
          answer(1),
          answer(2),
          mutateStep({ target: 1, by: 1, optimistic: "definition", updates: "set" }),
          succeed,
          { kind: "reorder", slot: 1 },
          answer(2),
        ],
      };
    },
  },
  {
    name: "a mutation starts in a layout effect of the commit that mounts a component it predicts",
    enters: ["a mutation starts in the commit that mounts a component it predicts"],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ input: 2 })],
        actions: [mutateStep({ via: "mounting" }), succeed, answer(1)],
      };
    },
  },
  {
    name: "a mutation predicts a value in the commit that mounts a component, after a refetch returns equal data",
    enters: ["a mutation starts in the commit that mounts a component it predicts"],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          { kind: "invalidate", input: 1 },
          answer(1),
          mutateStep({ optimistic: "value", via: "mounting" }),
        ],
      };
    },
  },
  {
    name: "a mutation predicts a value in the commit that mounts a component, after a refetch fails",
    enters: [
      "a mutation starts in the commit that mounts a component it predicts",
      "a refetch fails",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          { kind: "invalidate", input: 1 },
          answer(1, "failure"),
          mutateStep({ optimistic: "value", via: "mounting" }),
        ],
      };
    },
  },
  {
    name: "a mutation starts in the commit that mounts a component during another mutation's Action",
    enters: [
      "a mutation starts in the commit that mounts a component it predicts",
      "a component receives updaters as it mounts",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ mounted: false })],
        actions: [mutateStep(), mutateStep({ via: "mounting" })],
      };
    },
  },
  {
    name: "a component that mounts reports a throwing updater before a mutation starts in a layout effect of that commit",
    enters: [
      "a component receives updaters as it mounts",
      "an updater throws",
      "optimistic throws",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot()],
        actions: [
          { kind: "toggle", slot: 1 },
          mutateStep({ optimistic: "throwing updater" }),
          mutateStep({ optimistic: "throwing optimistic", via: "mounting" }),
        ],
      };
    },
  },
  {
    name: "two mutations predict one entry, and the later one fails first",
    enters: [
      "a component shows a prediction",
      "fn fails during an Action",
      "a mutation waits for refetches",
      "a component renders again during an Action",
    ],
    build: (): History => {
      return {
        ...base,
        actions: [
          mutateStep(),
          mutateStep({ by: 5, via: "direct" }),
          { kind: "settle", which: "newest", result: "failure" },
          { kind: "rerender", slot: 0 },
          succeed,
          answer(1),
          answer(2),
        ],
      };
    },
  },
  {
    name: "a target outside invalidates and awaits, with staleTime Infinity",
    enters: [
      "a target outside invalidates is refetched",
      "a target with staleTime Infinity is refetched",
    ],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        actions: [
          mutateStep({ definition: 3, invalidates: "none" }),
          succeed,
          answer(1),
          mutateStep({ definition: 1, optimistic: "definition", target: 2 }),
          succeed,
          answer(1),
          answer(2),
        ],
      };
    },
  },
  {
    name: "a component mounts during a mutation, before and after its refetch",
    enters: [
      "a component receives updaters as it mounts",
      "a component mounts during an Action",
      "a refetch fails",
      "invalidated data is fetched on mount",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          mutateStep({ optimistic: "definition" }),
          { kind: "toggle", slot: 1 },
          succeed,
          { kind: "toggle", slot: 1 },
          answer(1, "failure"),
          { kind: "toggle", slot: 1 },
          answer(2),
        ],
      };
    },
  },
  {
    name: "updaters and optimistic that throw, a value, and updates",
    enters: ["an updater throws", "optimistic throws"],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ kind: "queries" })],
        actions: [
          mutateStep({ optimistic: "throwing updater" }),
          mutateStep({ optimistic: "value", via: "direct" }),
          mutateStep({
            optimistic: "throwing optimistic",
            target: 2,
            definition: 2,
            invalidates: "none",
          }),
          succeed,
          succeed,
          succeed,
          answer(1),
          mutateStep({ updates: "set", definition: 2, invalidates: "named" }),
          succeed,
          answer(2),
        ],
      };
    },
  },
  {
    name: "a mutation without a component to receive it fails",
    enters: ["fn fails"],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ input: 2, mounted: false })],
        actions: [
          mutateStep({ via: "direct" }),
          { kind: "settle", which: "oldest", result: "failure" },
          { kind: "toggle", slot: 0 },
        ],
      };
    },
  },
  {
    name: "a refetch ends while a mutation outside an Action runs",
    enters: ["a refetch ends while a mutation runs"],
    build: (): History => {
      return {
        ...base,
        actions: [
          mutateStep({ target: 2, via: "direct" }),
          { kind: "server edits", input: 2 },
          { kind: "invalidate", input: 2 },
          answer(2),
          succeed,
          answer(2),
        ],
      };
    },
  },
  {
    name: "clear() runs twice during an Action, and the component fetches by the time it ends",
    enters: ["clear() runs again during an Action while a component waits"],
    build: (): History => {
      return {
        ...base,
        actions: [
          mutateStep({ target: 2, via: "direct" }),
          { kind: "clear" },
          { kind: "clear" },
          succeed,
          answer(2),
          answer(2),
        ],
      };
    },
  },
  {
    name: "a useQueries component reorders its entries in its fallback, then shows again",
    enters: ["a useQueries component shows again after it reordered its entries in its fallback"],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ kind: "queries" })],
        actions: [{ kind: "clear" }, { kind: "reorder", slot: 1 }, answer(2), answer(1)],
      };
    },
  },
  {
    name: "a useQueries component in its fallback reorders its entries, then updates removes the one it waits for",
    enters: ["updates removes an observed empty entry"],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ kind: "queries" })],
        actions: [
          { kind: "clear" },
          mutateStep({ target: 2, optimistic: "none", updates: "remove" }),
          { kind: "reorder", slot: 1 },
          succeed,
        ],
      };
    },
  },
  {
    name: "a useQueries component in its fallback renders again after updates removed one of its entries",
    enters: ["a component in its fallback starts a fetch as it renders again"],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ kind: "queries" })],
        actions: [
          { kind: "clear" },
          mutateStep({ target: 2, optimistic: "none", updates: "remove" }),
          succeed,
          { kind: "rerender", slot: 1 },
        ],
      };
    },
  },
  {
    name: "clear() during a mutation",
    enters: ["clear() during an Action", "a mutation from before clear() succeeds"],
    build: (): History => {
      return {
        ...base,
        actions: [
          mutateStep(),
          { kind: "clear" },
          answer(1),
          answer(2),
          mutateStep({ target: 2, via: "direct" }),
          succeed,
          succeed,
          answer(2),
        ],
      };
    },
  },
  {
    name: "components mount after the client stopped holding the updaters for their entry",
    enters: ["a component receives updaters as it mounts", "invalidated data is fetched on mount"],
    build: (): History => {
      return {
        ...base,
        strict: true,
        slots: [slot({ mounted: false }), slot({ input: 2 })],
        actions: [
          mutateStep({ optimistic: "definition" }),
          { kind: "toggle", slot: 0 },
          { kind: "toggle", slot: 0 },
          succeed,
          { kind: "toggle", slot: 0 },
          answer(1),
          answer(2),
          mutateStep({ target: 1, by: 5 }),
          { kind: "toggle", slot: 0 },
          { kind: "toggle", slot: 0 },
          succeed,
          answer(1),
          { kind: "rerender", slot: 0 },
          { kind: "toggle", slot: 0 },
          { kind: "toggle", slot: 0 },
          { kind: "rerender", slot: 1 },
          answer(2),
        ],
      };
    },
  },
  {
    name: "actions through useActionState run one at a time",
    enters: ["an action waits for the one before it", "a queued action starts"],
    build: (): History => {
      return {
        ...base,
        actions: [
          mutateStep({ via: "action" }),
          mutateStep({ via: "action", by: 5 }),
          succeed,
          answer(1),
          answer(2),
          { kind: "rerender", slot: 0 },
          succeed,
          answer(1),
          answer(2),
        ],
      };
    },
  },
  {
    name: "a component mounts while the refetch of its entry runs, and after clear()",
    enters: ["a component receives updaters as it mounts", "clear() during an Action"],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          mutateStep(),
          succeed,
          { kind: "toggle", slot: 1 },
          answer(1),
          mutateStep({ target: 1, by: 5 }),
          { kind: "toggle", slot: 1 },
          { kind: "clear" },
          answer(1),
          { kind: "toggle", slot: 1 },
          { kind: "rerender", slot: 1 },
          succeed,
        ],
      };
    },
  },
  {
    name: "a mutation escalates while another runs",
    enters: ["a mutation escalates", "a mutation escalates during an Action"],
    build: (): History => {
      return {
        ...base,
        actions: [
          mutateStep(),
          mutateStep({ target: 2, via: "direct" }),
          { kind: "settle", which: "oldest", result: "escalation" },
          succeed,
          answer(1),
          answer(2),
        ],
      };
    },
  },
  {
    name: "updates removes an entry cleared while observed",
    enters: ["updates removes an observed empty entry"],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ input: 2, mounted: false })],
        actions: [
          { kind: "clear" },
          mutateStep({ target: 1, updates: "remove", optimistic: "none", via: "direct" }),
          succeed,
          answer(1),
        ],
      };
    },
  },
  {
    name: "a mutation predicts a useQueries component that waits in its fallback for an entry updates removed",
    enters: [
      "updates removes an observed empty entry",
      "a mutation starts while a component it predicts waits for data",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ kind: "queries" })],
        actions: [
          { kind: "clear" },
          mutateStep({ target: 2, updates: "remove" }),
          succeed,
          mutateStep(),
        ],
      };
    },
  },
  {
    name: "a component mounts during an Action whose mutation sets a value",
    enters: ["a component receives updaters as it mounts", "a component mounts during an Action"],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ mounted: false })],
        actions: [
          mutateStep({ optimistic: "value" }),
          { kind: "toggle", slot: 0 },
          succeed,
          answer(1),
        ],
      };
    },
  },
  {
    name: "a mutation predicts a component that waits in its fallback, and fails before the data arrives",
    enters: [
      "a mutation starts while a component it predicts waits for data",
      "fn fails during an Action",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          { kind: "clear" },
          mutateStep({ optimistic: "definition" }),
          { kind: "settle", which: "oldest", result: "failure" },
          answer(1),
        ],
      };
    },
  },
  {
    name: "a mutation predicts a component that waits in its fallback with an updater that leaves its data, and fails before the data arrives",
    enters: [
      "a mutation starts while a component it predicts waits for data",
      "fn fails during an Action",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          { kind: "clear" },
          mutateStep({ target: 2, optimistic: "definition" }),
          { kind: "settle", which: "oldest", result: "failure" },
          answer(1),
        ],
      };
    },
  },
  {
    name: "a mutation outside any Action predicts a component that waits in its fallback, and fails after the data arrives",
    enters: [
      "a mutation starts while a component it predicts waits for data",
      "a component receives updaters as it shows again",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          { kind: "clear" },
          mutateStep({ optimistic: "definition", via: "direct" }),
          answer(1),
          { kind: "settle", which: "oldest", result: "failure" },
        ],
      };
    },
  },
  {
    name: "a mutation outside any Action predicts a component that waits in its fallback, and succeeds after the data arrives",
    enters: [
      "a mutation starts while a component it predicts waits for data",
      "a component receives updaters as it shows again",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          { kind: "clear" },
          mutateStep({ optimistic: "definition", via: "direct" }),
          answer(1),
          succeed,
          answer(1),
        ],
      };
    },
  },
  {
    name: "in StrictMode, a mutation outside any Action predicts a component that waits in its fallback with an updater that leaves its data, and the data arrives",
    enters: [
      "a mutation starts while a component it predicts waits for data",
      "a component receives updaters as it shows again",
    ],
    build: (): History => {
      return {
        ...base,
        strict: true,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          { kind: "clear" },
          mutateStep({ target: 2, optimistic: "definition", via: "direct" }),
          answer(1),
        ],
      };
    },
  },
  {
    name: "an action queued behind one that fails sets a value, and ends without a refetch",
    enters: [
      "a mutation a component received ends while another Action runs",
      "an action waits for the one before it",
    ],
    build: (): History => {
      return {
        ...base,
        definitionStaleTime: Infinity,
        slots: [slot(), slot({ mounted: false })],
        actions: [
          mutateStep({ via: "action" }),
          mutateStep({ via: "action", by: 5, updates: "remove", optimistic: "value" }),
          { kind: "settle", which: "oldest", result: "failure" },
          { kind: "settle", which: "newest", result: "success" },
        ],
      };
    },
  },
  {
    name: "updates removes an entry of a component in its fallback, then another component mounts",
    enters: [
      "updates removes an observed empty entry",
      "a component in its fallback starts a fetch as the root renders",
    ],
    build: (): History => {
      return {
        ...base,
        slots: [slot({ mounted: false }), slot({ kind: "queries", mounted: false })],
        actions: [
          { kind: "toggle", slot: 1 },
          { kind: "clear" },
          mutateStep({ target: 2, updates: "remove" }),
          succeed,
          { kind: "toggle", slot: 0 },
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

const reached = (_: History, __: readonly Observation[], expected: Expected) => {
  return expected.reach;
};

oracleProperty({
  id: "optimistic/predicted",
  law: {
    statement:
      "For every history, while an Action runs, a component shows as data the data it showed when the Action started, or when it first committed during it, with the updaters it received applied in the order their mutations started, skipping an updater that throws, and as confirmed that data without them; a component that mounts while an Action runs applies a prediction only to data from before that mutation's refetch. Once a call queued by useActionState starts while no other Action runs, a component may instead show the data from that moment, and may leave out the updaters of the mutations that had ended; it never applies an updater to data from after its mutation ended.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-04: useOptimistic holds the predictions inside useQuery, each updater receives the value that earlier mutations predict, and confirmed is the value without them. A component that mounts during the mutation applies them too. Decision by nkfr26 (GitHub nkfr26), 2026-12-29: it applies them only to data from before the mutation's refetch, because the refetched data already holds the change. Decision by nkfr26 (GitHub nkfr26), 2026-12-30: when a call waited in the queue of useActionState, the results of the Actions before it may show from when it starts, at the latest when every Action ends.",
    limits:
      "Time does not pass; components read data and confirmed; no render throws to an Error Boundary but the caller's (no failed fetch without data while mounted, no mutation after escalation, no queued action behind an escalating mutation); a component cleared during an Action does not restart a fetch removed by updates while in its fallback; an entry that clear() empties again during an Action, while a component in its fallback waits for it, is not fetched again, written, or answered, and the component is not unmounted, before the Action ends; after a queued call splits the Actions, no component in its fallback needs a new fetch before or as they end; in StrictMode, no component that waits in its fallback during an Action shows an entry whose refetch failed before the Action ends; after clear() while an Action runs, affected components are not checked until the Action ends; after a mutation escalates while an Action runs, no component is checked again.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: compareViews(PREDICTED, true),
  calibrations: [
    {
      name: "a running mutation's prediction disappears as the queued action before it ends",
      law: PREDICTED,
      history: {
        constructed:
          "a queued action ends while an Action that started after it runs, with a prediction before both",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 5, (value) => {
          return {
            ...value,
            views: [
              ...value.views.slice(0, 1),
              {
                status: "shown",
                results: [{ data: { id: 2, value: 20 }, confirmed: { id: 2, value: 20 } }],
              },
            ],
          };
        });
      },
    },
    {
      name: "a failed prediction applies to data that the queued action after it wrote",
      law: PREDICTED,
      history: {
        constructed:
          "the first of three queued actions predicts a value and fails, and the second writes the entry",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 5, (value) => {
          return {
            ...value,
            views: [
              {
                status: "shown",
                results: [{ data: { id: 1, value: 12 }, confirmed: { id: 1, value: 11 } }],
              },
              ...value.views.slice(1, 2),
            ],
          };
        });
      },
    },
    {
      name: "a mounted component commits its mount's data again after the later updater",
      law: PREDICTED,
      history: {
        constructed:
          "a mutation starts in the commit that mounts a component during another mutation's Action",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 2, (value) => {
          return { ...value, commits: [...value.commits, ...value.commits.slice(0, 1)] };
        });
      },
    },
    {
      name: "a component that mounts as the refetch ends applies the prediction to the refetched data",
      law: PREDICTED,
      history: {
        constructed:
          "a component mounts as the refetch of a prediction for it ends, while the mutation awaits another",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 3, (value) => {
          return {
            ...value,
            views: [
              {
                status: "shown",
                results: [{ data: { id: 1, value: 12 }, confirmed: { id: 1, value: 11 } }],
              },
              ...value.views.slice(1, 2),
            ],
          };
        });
      },
    },
    {
      name: "the later mutation's updater is applied first",
      law: PREDICTED,
      history: { constructed: "two mutations predict one entry, and the later one fails first" },
      corrupt: (trace) => {
        return corruptStep(trace, 1, (value) => {
          return {
            ...value,
            views: [
              {
                status: "shown",
                results: [{ data: { id: 1, value: 10 }, confirmed: { id: 1, value: 10 } }],
              },
              ...value.views.slice(1, 2),
            ],
          };
        });
      },
    },
  ],
  owns: [
    "src/core/optimistic.ts#predictionFor",
    "src/core/define-mutation.ts#defineMutation",
    "src/react/use-mutation.ts#useMutation",
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#reducer",
    "src/react/use-base-query.ts#predict",
    "src/react/use-base-query.ts#predicted",
    "src/react/use-base-query.ts#reportFailures",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "optimistic/settled",
  law: {
    statement:
      "For every history, once no Action runs, a component shows as data and confirmed the data in the cache, with no updater.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-04: predictions are never written to the cache, so the last value on the screen is the server's and no rollback is needed. When the refetch of a predicted entry fails, the component shows the value from before the prediction.",
    limits:
      "Time does not pass; components read data and confirmed; no failed fetch without data while mounted, no mutation after escalation, and no queued action behind an escalating mutation; a component cleared during an Action does not restart a fetch removed by updates while in its fallback; an entry that clear() empties again during an Action, while a component in its fallback waits for it, is not fetched again, written, or answered, and the component is not unmounted, before the Action ends; after a queued call splits the Actions, no component in its fallback needs a new fetch before or as they end; in StrictMode, no component that waits in its fallback during an Action shows an entry whose refetch failed before the Action ends; after a mutation escalates while an Action runs, no component is checked again.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: compareViews(SETTLED, false),
  calibrations: [
    {
      name: "the prediction stays after the mutation",
      law: SETTLED,
      history: { constructed: "two mutations predict one entry, and the later one fails first" },
      corrupt: (trace) => {
        return corruptStep(trace, 7, (value) => {
          return {
            ...value,
            views: [
              {
                status: "shown",
                results: [{ data: { id: 1, value: 99 }, confirmed: { id: 1, value: 11 } }],
              },
              {
                status: "shown",
                results: [{ data: { id: 2, value: 20 }, confirmed: { id: 2, value: 20 } }],
              },
            ],
          };
        });
      },
    },
    {
      name: "a commit outside any Action shows a prediction before the last one",
      law: SETTLED,
      history: { constructed: "two mutations predict one entry, and the later one fails first" },
      corrupt: (trace) => {
        return corruptStep(trace, 0, (value) => {
          return {
            ...value,
            commits: [
              {
                slot: 0,
                results: [{ data: { id: 1, value: 11 }, confirmed: { id: 1, value: 10 } }],
              },
              ...value.commits,
            ],
          };
        });
      },
    },
  ],
  owns: [
    "src/core/optimistic.ts#predictionFor",
    "src/core/define-mutation.ts#defineMutation",
    "src/react/use-mutation.ts#useMutation",
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#reducer",
    "src/react/use-base-query.ts#predict",
    "src/react/use-base-query.ts#predicted",
    "src/react/use-base-query.ts#reportFailures",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "optimistic/refetches",
  law: {
    statement:
      "For every successful mutation, each entry its set points to, except those updates wrote or removed, is invalidated, and the mutation waits for its refetch, also outside invalidates and awaits and with a definition's staleTime: Infinity; a mutation whose optimistic throws gets no such entry; calls through useActionState run one at a time; a mutation whose toError throws rejects and reaches the caller's Error Boundary.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-07: a predicted entry is always invalidated and awaited, whatever invalidates and awaits say, because the screen would otherwise return to the old value after a successful mutation. Entries that updates wrote or removed need no refetch. When toError throws, the hook throws the error during render, because React does not pass errors of event handlers to the Error Boundary.",
    limits:
      "No failed fetch without data while mounted, no mutation after escalation, and no queued action behind an escalating mutation; a component cleared during an Action does not restart a fetch removed by updates while in its fallback; an entry that clear() empties again during an Action, while a component in its fallback waits for it, is not fetched again, written, or answered, and the component is not unmounted, before the Action ends; after a queued call splits the Actions, no component in its fallback needs a new fetch before or as they end; in StrictMode, no component that waits in its fallback during an Action shows an entry whose refetch failed before the Action ends; fetches are counted per entry, except while an Action runs for an entry that a component shows whose renders React decides after clear(); after a mutation escalates while an Action runs, only the mutations' promises right after it and the caller once every mutation has settled are checked; a mutation's promise is seen settled or pending after each action.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: checkRefetches,
  calibrations: [
    {
      name: "in StrictMode, a component that shows again starts no fetch for its invalidated data",
      law: REFETCHES,
      history: {
        constructed:
          "in StrictMode, a useQueries component shows again after the refetch of one of its entries failed",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 5, (value) => {
          return { ...value, asked: [2, 1] };
        });
      },
    },
    {
      name: "the mutation ends before the target's refetch",
      law: REFETCHES,
      history: { constructed: "a target outside invalidates and awaits, with staleTime Infinity" },
      corrupt: (trace) => {
        return corruptStep(trace, 2, (value) => {
          return { ...value, outcomes: ["success"] };
        });
      },
    },
    {
      name: "a component in its fallback starts no fetch as the root renders",
      law: REFETCHES,
      history: {
        constructed:
          "updates removes an entry of a component in its fallback, then another component mounts",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 5, (value) => {
          return { ...value, asked: [2, 1] };
        });
      },
    },
    {
      name: "the caller stays alive after a mutation escalates during an Action and every mutation settles",
      law: REFETCHES,
      history: { constructed: "a mutation escalates while another runs" },
      corrupt: (trace) => {
        return corruptStep(trace, 6, (value) => {
          return { ...value, caller: "alive" };
        });
      },
    },
  ],
  owns: [
    "src/core/optimistic.ts#predictionFor",
    "src/core/define-mutation.ts#defineMutation",
    "src/react/use-mutation.ts#useMutation",
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#reducer",
    "src/react/use-base-query.ts#predict",
    "src/react/use-base-query.ts#predicted",
    "src/react/use-base-query.ts#reportFailures",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "optimistic/reports",
  law: {
    statement:
      "For every history, an updater that throws is reported once, when a component first renders it, and an optimistic that throws is reported once, when the mutation is called.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-07: when a function of the app throws, reportError receives the error. An updater runs on each render, so its error is reported only the first time.",
    limits:
      "No failed fetch without data while mounted, no mutation after escalation, and no queued action behind an escalating mutation; a component cleared during an Action does not restart a fetch removed by updates while in its fallback; an entry that clear() empties again during an Action, while a component in its fallback waits for it, is not fetched again, written, or answered, and the component is not unmounted, before the Action ends; after a queued call splits the Actions, no component in its fallback needs a new fetch before or as they end; in StrictMode, no component that waits in its fallback during an Action shows an entry whose refetch failed before the Action ends; reports are not checked after any clear(), or after a mutation escalates while an Action runs.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: checkReports,
  calibrations: [
    {
      name: "an updater that throws is reported at each render",
      law: REPORTS,
      history: { constructed: "updaters and optimistic that throw, a value, and updates" },
      corrupt: (trace) => {
        return corruptStep(trace, 2, (value) => {
          return { ...value, reports: ["updater 0", "updater 0"] };
        });
      },
    },
  ],
  owns: [
    "src/core/optimistic.ts#predictionFor",
    "src/core/define-mutation.ts#defineMutation",
    "src/react/use-mutation.ts#useMutation",
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#reducer",
    "src/react/use-base-query.ts#predict",
    "src/react/use-base-query.ts#predicted",
    "src/react/use-base-query.ts#reportFailures",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "optimistic/renders",
  law: {
    statement:
      "For every history, a useQuery/useQueries component commits a new render only when data or confirmed changes by Object.is, when it shows again after its fallback, when it receives an updater that leaves its data as it was, when every Action ends, or a call queued by useActionState starts while no other Action runs, or such a call ends or another component unmounts after that, after such an updater or a change of its data, or when it renders for a reason of its own.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-18: equal data notifies nobody. React applies the updates that an Action held when it ends, so a component whose data changed and changed back renders then. Decision by nkfr26 (GitHub nkfr26), 2026-12-30: when a call waited in the queue of useActionState, the results of the Actions before it may show from when it starts, at the latest when every Action ends.",
    limits:
      "Renders are observed through commits, so a render React discards without committing is not observed; no failed fetch without data while mounted, no mutation after escalation, and no queued action behind an escalating mutation; a component cleared during an Action does not restart a fetch removed by updates while in its fallback; an entry that clear() empties again during an Action, while a component in its fallback waits for it, is not fetched again, written, or answered, and the component is not unmounted, before the Action ends; after a queued call splits the Actions, no component in its fallback needs a new fetch before or as they end; in StrictMode, no component that waits in its fallback during an Action shows an entry whose refetch failed before the Action ends; after clear() while an Action runs, affected components are not checked until the Action ends; after a mutation escalates while an Action runs, no component is checked again.",
  },
  histories: historiesFor(),
  model,
  reached,
  driver: drive,
  check: checkRenders,
  calibrations: [
    {
      name: "a component renders twice with nothing changed when the queued action ends",
      law: RENDERS,
      history: {
        constructed:
          "a queued action ends while an Action that started after it runs, with an updater that throws before both",
      },
      corrupt: (trace) => {
        return corruptStep(trace, 5, (value) => {
          return {
            ...value,
            events: value.events.flatMap((event) => {
              return event.slot === 0 ? [event, { ...event, resultCode: "#again" }] : [event];
            }),
          };
        });
      },
    },
    {
      name: "a component renders again when the refetch of its entry starts",
      law: RENDERS,
      history: { constructed: "a target outside invalidates and awaits, with staleTime Infinity" },
      corrupt: (trace) => {
        const shown = stepsOf(trace)
          .slice(0, 2)
          .flatMap(({ events }) => {
            return events;
          })
          .findLast((event) => {
            return event.slot === 0 && event.kind === "render";
          });

        return corruptStep(trace, 2, (value) => {
          return shown === undefined
            ? value
            : { ...value, events: [...value.events, { ...shown, resultCode: "#again" }] };
        });
      },
    },
    {
      name: "a component commits its old data before the prediction it received",
      law: RENDERS,
      history: { constructed: "two mutations predict one entry, and the later one fails first" },
      corrupt: (trace) => {
        const first = stepsOf(trace)[0]?.events.find((event) => {
          return event.slot === 0 && event.kind === "render";
        });

        return corruptStep(trace, 1, (value) => {
          return first === undefined
            ? value
            : { ...value, events: [{ ...first, resultCode: "#before" }, ...value.events] };
        });
      },
    },
  ],
  owns: [
    "src/core/optimistic.ts#predictionFor",
    "src/core/define-mutation.ts#defineMutation",
    "src/react/use-mutation.ts#useMutation",
    "src/react/use-base-query.ts#useBaseQuery",
    "src/react/use-base-query.ts#reducer",
    "src/react/use-base-query.ts#predict",
    "src/react/use-base-query.ts#predicted",
    "src/react/use-base-query.ts#reportFailures",
    "src/core/query-client.ts#createQueryClient",
  ],
});
