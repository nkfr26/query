/*
This oracle owns what `client.query()`, `client.get()`, `client.set()`, and `client.invalidate()`
give back while `remove`, `clear()`, the server's answers, and time interleave: each call's
result, which fetches run and which are aborted, what `queries.onError` hears, and the data each
entry holds until garbage collection drops it. It owns `src/core/query-client.ts#createQueryClient`.

```ts
await client.query(entry); // → the cached data, without calling fn, while it is younger than staleTime
// while a fetch runs: set(entry, v) → v; invalidate(entry) → the next fetch's result; remove, clear() → reject
client.get(entry); // → the data last written; a failed fetch keeps it; gone gcTime after the last write
client.set(entry, (old) => next); // → next, from the data the entry holds; nothing without data
await client.invalidate(); // → resolves once the refetches end, and never rejects
```

Why does a caller that waits on a fetch get the value that `set` wrote, though the fetch it waited
on never finished? Because `set` ends the fetch: a fetch that started before the write may carry
older data, so its result is dropped, its signal aborts, and the caller gets what the cache holds.

Three parts decide every result. The age: data is fresh while it is younger than the staleTime of
the call, the definition, or the client, the first one given, with NaN as 0; data whose time is
later than now, which a server clock ahead of the browser's gives, is as young as data just written.
The mark: invalidated data is stale until new data is written, whatever its age. The fetch: an entry
runs at most one fetch, every caller that needs data waits on it, and `set`, `invalidate`, `remove`,
and `clear()` end it, while received data ends only a fetch of a next page. Time also drops an entry
that no fetch runs for, `gcTime` after its last write or fetch.

The laws:

- Fresh data. For every entry with data that is not invalidated, `client.query` returns that data
  without calling fn while it is younger than the staleTime, and fetches otherwise.
- One fetch. For every set of calls that need data while a fetch runs, fn runs once and every caller
  waits on it; `set`, `invalidate`, `remove`, and `clear()` end the running fetch and abort its
  signal, received data ends a running fetch of a next page, and nothing else does.
- Waiting callers. For every caller that waits on a fetch, a `set` gives it the written value, an
  `invalidate` the next fetch's result, `remove` and `clear()` reject it, and a failed fetch, an
  `undefined` result included, rejects it with the fetch's error, which `queries.onError` also hears
  once, with whether the entry had data. A caller still gets that error when `queries.onError`
  invalidates, writes, or queries the entry; when it removes the entry or calls `clear()`, the
  caller gets an `AbortError`.
- Invalidate. For every invalidated entry, `client.query` fetches even within staleTime until new
  data is written, also after a failed refetch; a running fetch starts again; and the promise of
  `client.invalidate` resolves once those fetches end, and never rejects.
- Data stays. For every sequence of calls, `client.get` returns the data last written by a fetch, by
  `set` (an updater gets the entry's data, and each entry's input when `set` gets a definition), or
  by a fetch's `context.client.set` unless `clear()` ran since that fetch started; a failed fetch,
  an invalidate, and `set(entry, undefined)` keep it (and `set(entry, undefined)` on an absent entry
  does not create one); `remove` of an entry that no component shows and `clear()` drop it; and on a
  browser, an entry that no fetch runs for is dropped `gcTime` after its last write or fetch end,
  the definition's `gcTime` first, at least 1 second, at most what `setTimeout` can wait, never on a
  server unless the client sets `gcTime`.

How the oracle knows: the model steps each action through the three parts and the garbage
collector, and predicts, after the microtasks that follow it, which calls settled and how, how many
fetches have started and which are aborted, what `queries.onError` heard, what errors were reported
to `reportError`, and what `client.get` returns for each entry and for the `detail` definition. The
driver calls the real client on a fake clock, with an `fn` whose answers the history decides, in
the order the fetches started.

Limits: no component observes an entry, so a removed entry is dropped at once (the React side of
the client, its observers, optimistic layers, and refetch on focus, belongs to other oracles);
mutations are not called; values are strings, so structural sharing (`replaceEqualDeep`) and
development freezing (`freezeInDevelopment`) are not exercised here.
*/

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";
import { vi } from "vite-plus/test";

import { defineQueries, describeScope } from "../../src/index.ts";
import type { QueryClient, QueryEntry } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";

type EntryKey = "detail/0" | "detail/1" | "summary/0" | "other/0";

const ENTRY_KEYS = ["detail/0", "detail/1", "summary/0", "other/0"] as const;

type Override = "none" | number;

type Scope = "entry 0" | "entry 1" | "definition" | "namespace" | "all";

type Answer = "ok" | "fail" | "undefined" | "ok, and set the other entry";

type SetForm = "value" | "undefined" | "updater" | "updater undefined";

type OnError =
  | "nothing"
  | "throw"
  | "query"
  | "query, answered at once"
  | "set"
  | "invalidate"
  | "remove"
  | "clear";

type Action =
  | { readonly kind: "query"; readonly id: EntryKey; readonly staleTime: Override }
  | { readonly kind: "respond"; readonly id: EntryKey; readonly answer: Answer }
  | { readonly kind: "set"; readonly id: EntryKey; readonly form: SetForm }
  | { readonly kind: "set and remove"; readonly id: EntryKey }
  | { readonly kind: "set definition" }
  | { readonly kind: "invalidate"; readonly scope: Scope }
  | { readonly kind: "remove"; readonly id: EntryKey }
  | { readonly kind: "clear" }
  | { readonly kind: "advance"; readonly ms: number };

type ActionOf<K extends Action["kind"]> = Extract<Action, { readonly kind: K }>;

interface History {
  readonly environment: "server" | "browser";
  readonly clientStaleTime: "absent" | number;
  readonly definitionStaleTime: "absent" | number;
  readonly clientGcTime: "absent" | number;
  readonly definitionGcTime: "absent" | number;
  readonly onError: OnError;
  readonly actions: readonly Action[];
}

const entryKeyArb = fc.constantFrom<EntryKey>(
  "detail/0",
  "detail/0",
  "detail/1",
  "detail/1",
  "summary/0",
  "other/0"
);

const MAX_TIMER = 2 ** 31 - 1;

const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("query" as const),
      id: entryKeyArb,
      staleTime: fc.constantFrom<Override>("none", "none", 0, 1000, Number.NaN, Infinity),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("respond" as const),
      id: entryKeyArb,
      answer: fc.constantFrom<Answer>(
        "ok",
        "ok",
        "fail",
        "undefined",
        "ok, and set the other entry"
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("set" as const),
      id: entryKeyArb,
      form: fc.constantFrom<SetForm>("value", "undefined", "updater", "updater undefined"),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("set and remove" as const), id: entryKeyArb }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("set definition" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("invalidate" as const),
      scope: fc.constantFrom<Scope>("entry 0", "entry 1", "definition", "namespace", "all"),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("remove" as const), id: entryKeyArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("clear" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("advance" as const),
      // -5000: the wall clock goes back 5 seconds; timers keep their remaining time.
      ms: fc.constantFrom(0, 1, 999, 1000, 59_999, 60_000, 299_999, 300_000, MAX_TIMER - 1, -5000),
    }),
  }
);

const histories: fc.Arbitrary<History> = fc.record({
  environment: fc.constantFrom("server" as const, "browser" as const),
  clientStaleTime: fc.constantFrom<"absent" | number>(
    "absent",
    0,
    1000,
    60_000,
    Number.NaN,
    Infinity
  ),
  definitionStaleTime: fc.constantFrom<"absent" | number>(
    "absent",
    1000,
    60_000,
    Number.NaN,
    Infinity
  ),
  clientGcTime: fc.constantFrom<"absent" | number>(
    "absent",
    0,
    1000,
    60_000,
    Number.NaN,
    2 ** 40,
    Infinity
  ),
  definitionGcTime: fc.constantFrom<"absent" | number>("absent", "absent", 2000),
  onError: fc.constantFrom<OnError>(
    "nothing",
    "throw",
    "query",
    "query, answered at once",
    "set",
    "invalidate",
    "remove",
    "clear"
  ),
  actions: fc.array(action, { maxLength: 14 }),
});

const T0 = 1_700_000_000_000;
const MIN_GC = 1000;
const BROWSER_DEFAULT_GC = 5 * 60 * 1000;

const FRESH = "fresh data";
const ONE_FETCH = "one fetch";
const WAITING = "waiting callers";
const INVALIDATE = "invalidate";
const STAYS = "data stays";

type Law = typeof FRESH | typeof ONE_FETCH | typeof WAITING | typeof INVALIDATE | typeof STAYS;

interface Step {
  // How many times fn has run for each entry.
  readonly calls: readonly number[];
  // The fetches whose signal has aborted, by the order they started.
  readonly aborted: readonly number[];
  // The callers that settled in this step, by the index of the action that made them.
  readonly settled: readonly (readonly [number, string])[];
  // What queries.onError heard in this step: the error, whether the entry had data, and its entry.
  readonly errors: readonly (readonly [string, boolean, string])[];
  // What reportError received in this step (from a throwing onError).
  readonly reported: readonly string[];
  readonly gets: readonly (string | null)[];
  readonly definitionGets: readonly (readonly [number, string])[];
}

interface Expected {
  readonly steps: readonly Step[];
  // The law that owes each step's fn calls, and each caller's outcome.
  readonly callLaws: readonly Law[];
  readonly settleLaws: ReadonlyMap<number, Law>;
  readonly reach: readonly string[];
}

interface Waiter {
  readonly caller: number;
  readonly kind: "query" | "invalidate";
}

interface Entry {
  data: { readonly value: string; readonly at: number } | undefined;
  invalidated: boolean;
  fetchIndex: number | undefined;
  waiters: Waiter[];
  dropAt: number | undefined;
  writtenAtElapsed: number | undefined;
}

interface ModelCall {
  readonly id: EntryKey;
  readonly clears: number;
  answered: boolean;
  aborted: boolean;
}

function inputOf(key: EntryKey): 0 | 1 {
  return key === "detail/1" ? 1 : 0;
}

function describeEntryKey(key: EntryKey): string {
  switch (key) {
    case "detail/0": {
      return "oracle-cache/detail/0";
    }

    case "detail/1": {
      return "oracle-cache/detail/1";
    }

    case "summary/0": {
      return "oracle-cache/summary/0";
    }

    case "other/0": {
      return "oracle-other/item/0";
    }

    default: {
      return key;
    }
  }
}

function otherEntryOf(key: EntryKey): EntryKey {
  return key === "detail/0" ? "detail/1" : "detail/0";
}

function staleTimeOf(history: History, override: Override): number {
  if (override !== "none") {
    return override;
  }

  if (history.definitionStaleTime !== "absent") {
    return history.definitionStaleTime;
  }

  return history.clientStaleTime === "absent" ? 0 : history.clientStaleTime;
}

function rawGcTimeOf(history: History): number {
  const client = history.clientGcTime === "absent" ? undefined : history.clientGcTime;

  return history.environment === "server"
    ? (client ?? Infinity)
    : ((history.definitionGcTime === "absent" ? undefined : history.definitionGcTime) ??
        client ??
        BROWSER_DEFAULT_GC);
}

// The garbage collector's wait: never on a server unless the client sets gcTime; the definition's
// gcTime first on a browser; NaN as 0; at least 1 second; at most what setTimeout can wait.
function gcWaitOf(history: History): number | undefined {
  const time = rawGcTimeOf(history);

  return time === Infinity
    ? undefined
    : Math.min(Math.max(MIN_GC, Number.isNaN(time) ? 0 : time), MAX_TIMER);
}

function inScope(scope: Scope, key: EntryKey): boolean {
  switch (scope) {
    case "entry 0": {
      return key === "detail/0";
    }

    case "entry 1": {
      return key === "detail/1";
    }

    case "definition": {
      return key === "detail/0" || key === "detail/1";
    }

    case "namespace": {
      return key !== "other/0";
    }

    case "all": {
      return true;
    }

    default: {
      return false;
    }
  }
}

function callerInOnError(history: History, index: number): number {
  return history.actions.length + index;
}

function model(history: History): Expected {
  const entries = new Map<EntryKey, Entry>();
  const calls: ModelCall[] = [];
  const pendingInvalidates = new Map<number, Set<EntryKey>>();
  const settleLaws = new Map<number, Law>();
  const callLaws: Law[] = [];
  const steps: Step[] = [];
  const reach = new Set<string>();
  const gcWait = gcWaitOf(history);
  let now = T0;
  // Time that timers see: it never goes back.
  let elapsed = 0;
  let clears = 0;

  const cancelledCollections = new Map<
    EntryKey,
    { readonly dueAt: number; readonly by: "remove()" | "clear()" }
  >();

  const ensure = (key: EntryKey): Entry => {
    const existing = entries.get(key);

    if (existing !== undefined) {
      return existing;
    }

    const created: Entry = {
      data: undefined,
      invalidated: false,
      fetchIndex: undefined,
      waiters: [],
      dropAt: undefined,
      writtenAtElapsed: undefined,
    };

    entries.set(key, created);

    return created;
  };

  const collect = (entry: Entry) => {
    entry.writtenAtElapsed = elapsed;
    entry.dropAt = gcWait === undefined ? undefined : elapsed + gcWait;
  };

  // The fetch ends: each query caller gets `outcome`, each invalidate caller stops waiting on it.
  const endFetch = (
    key: EntryKey,
    entry: Entry,
    outcome: string,
    settled: [number, string][],
    abort: boolean
  ) => {
    const call = entry.fetchIndex === undefined ? undefined : calls[entry.fetchIndex];

    if (abort && call !== undefined) {
      call.aborted = true;
    }

    for (const waiter of entry.waiters) {
      if (waiter.kind === "query") {
        settled.push([waiter.caller, outcome]);
        settleLaws.set(waiter.caller, settleLaws.get(waiter.caller) ?? WAITING);
      } else {
        const waiting = pendingInvalidates.get(waiter.caller);
        waiting?.delete(key);

        if (waiting?.size === 0) {
          pendingInvalidates.delete(waiter.caller);
          settled.push([waiter.caller, "resolved"]);
        }
      }
    }

    entry.fetchIndex = undefined;
    entry.waiters = [];
  };

  // A new fetch aborts the running one; its waiters wait on the new one.
  const startFetch = (key: EntryKey, entry: Entry) => {
    const old = entry.fetchIndex === undefined ? undefined : calls[entry.fetchIndex];

    if (old !== undefined) {
      old.aborted = true;
    }

    calls.push({ id: key, clears, answered: false, aborted: false });
    entry.fetchIndex = calls.length - 1;
    entry.dropAt = undefined;
  };

  // A write ends the running fetch: aborted when the write is a set, not when it is the fetch's own
  // result.
  const write = (
    key: EntryKey,
    entry: Entry,
    value: string,
    settled: [number, string][],
    byFetch = false
  ) => {
    entry.data = { value, at: now };
    entry.invalidated = false;

    if (entry.fetchIndex !== undefined) {
      endFetch(key, entry, `value ${value}`, settled, !byFetch);
    }

    collect(entry);
  };

  const drop = (key: EntryKey, settled: [number, string][], by: "remove()" | "clear()") => {
    const entry = entries.get(key);

    if (entry !== undefined) {
      if (entry.fetchIndex !== undefined) {
        endFetch(key, entry, "aborted", settled, true);
      }

      if (entry.dropAt !== undefined && !cancelledCollections.has(key)) {
        cancelledCollections.set(key, { dueAt: entry.dropAt, by });
      }

      entries.delete(key);
    }
  };

  const query = (step: ActionOf<"query">, index: number, settled: [number, string][]): Law => {
    const entry = ensure(step.id);
    const limit = staleTimeOf(history, step.staleTime);
    // The age: data from a later time than now counts as just written, and NaN counts as 0.
    const age = Math.max(0, now - (entry.data?.at ?? now));
    const young = entry.data !== undefined && age < (Number.isNaN(limit) ? 0 : limit);

    if (entry.data !== undefined && now < entry.data.at) {
      reach.add("the clock goes back");
    }

    if (entry.data !== undefined && !entry.invalidated && Number.isNaN(limit)) {
      reach.add("NaN staleTime");
    }

    if (entry.data !== undefined && !entry.invalidated && limit > 0 && age === limit) {
      reach.add("exactly staleTime old");
    }

    if (young && !entry.invalidated && entry.data !== undefined) {
      settled.push([index, `value ${entry.data.value}`]);
      settleLaws.set(index, FRESH);
      reach.add("fresh data returned");

      return FRESH;
    }

    entry.waiters.push({ caller: index, kind: "query" });

    if (entry.fetchIndex !== undefined) {
      reach.add("joined a fetch");

      return ONE_FETCH;
    }

    startFetch(step.id, entry);

    if (!young) {
      return FRESH;
    }

    reach.add("invalidated within staleTime");
    settleLaws.set(index, INVALIDATE);

    return INVALIDATE;
  };

  const fail = (
    step: ActionOf<"respond">,
    index: number,
    entry: Entry,
    settled: [number, string][],
    errors: [string, boolean, string][]
  ) => {
    const message = step.answer === "fail" ? `fail@${index}` : "an undefined result";

    if (entry.data !== undefined) {
      reach.add("a refetch failed with data");
    }

    if (step.answer === "undefined") {
      reach.add("fn returned undefined");
    }

    errors.push([message, entry.data !== undefined, describeEntryKey(step.id)]);

    const dropped = history.onError === "remove" || history.onError === "clear";
    endFetch(step.id, entry, dropped ? "aborted" : `error ${message}`, settled, false);
    collect(entry);
  };

  const respond = (
    step: ActionOf<"respond">,
    index: number,
    settled: [number, string][],
    errors: [string, boolean, string][]
  ) => {
    const callIndex = calls.findIndex((candidate) => {
      return candidate.id === step.id && !candidate.answered;
    });

    const call = calls[callIndex];

    if (call === undefined) {
      return;
    }

    call.answered = true;
    const other = otherEntryOf(step.id);

    // A fetch's context.client.set writes unless clear() ran since the fetch started.
    if (step.answer === "ok, and set the other entry") {
      if (call.clears === clears) {
        reach.add("fn set another entry");
        write(other, ensure(other), `push@${index}`, settled);
      } else {
        reach.add("fn set another entry after clear()");
      }
    }

    const entry = entries.get(step.id);

    if (entry === undefined || entry.fetchIndex !== callIndex) {
      return;
    }

    if (step.answer === "ok" || step.answer === "ok, and set the other entry") {
      write(step.id, entry, `fn@${index}`, settled, true);
    } else {
      fail(step, index, entry, settled, errors);
    }
  };

  const set = (step: ActionOf<"set">, index: number, settled: [number, string][]) => {
    const existing = entries.get(step.id);

    if (step.form === "undefined") {
      reach.add(
        existing?.data !== undefined || existing?.fetchIndex !== undefined
          ? "set undefined"
          : "set undefined on absent entry"
      );

      return;
    }

    if (step.form === "updater undefined") {
      if (existing?.data !== undefined) {
        reach.add("updater returned undefined");
      }

      return;
    }

    const entry = step.form === "updater" ? existing : ensure(step.id);

    if (entry === undefined || (step.form === "updater" && entry.data === undefined)) {
      return;
    }

    if (entry.fetchIndex !== undefined) {
      reach.add("set during a fetch");
    }

    if (step.form === "updater") {
      reach.add("an updater on an entry");
    }

    write(
      step.id,
      entry,
      step.form === "value"
        ? `set@${index}`
        : `${entry.data?.value ?? ""}~${index}/${inputOf(step.id)}`,
      settled
    );
  };

  const setDefinition = (index: number, settled: [number, string][]) => {
    for (const [key, entry] of entries) {
      if ((key === "detail/0" || key === "detail/1") && entry.data !== undefined) {
        reach.add("set by definition");
        write(key, entry, `${entry.data.value}+${index}/${inputOf(key)}`, settled);
      }
    }
  };

  const invalidate = (step: ActionOf<"invalidate">, index: number, settled: [number, string][]) => {
    settleLaws.set(index, INVALIDATE);
    const waitsOn = new Set<EntryKey>();

    for (const [key, entry] of entries) {
      if (inScope(step.scope, key)) {
        entry.invalidated = true;

        if (entry.fetchIndex !== undefined) {
          reach.add("invalidate during a fetch");
          startFetch(key, entry);
          entry.waiters.push({ caller: index, kind: "invalidate" });
          waitsOn.add(key);
        }
      }
    }

    if (waitsOn.size === 0) {
      settled.push([index, "resolved"]);
    } else {
      pendingInvalidates.set(index, waitsOn);
    }
  };

  const clear = (settled: [number, string][]) => {
    if (
      [...entries.values()].some((entry) => {
        return entry.fetchIndex !== undefined;
      })
    ) {
      reach.add("clear during a fetch");
    }

    clears += 1;

    for (const key of entries.keys()) {
      drop(key, settled, "clear()");
    }
  };

  const handleError = (
    key: EntryKey,
    index: number,
    settled: [number, string][],
    reported: string[]
  ) => {
    const entry = ensure(key);

    if (entry.data === undefined && history.onError !== "nothing") {
      reach.add(`onError did "${history.onError}" with an entry without data`);
    }

    switch (history.onError) {
      case "throw": {
        reported.push("onError@boom");
        break;
      }

      case "query":
      case "query, answered at once": {
        const started = calls.length;
        query(
          { kind: "query", id: key, staleTime: "none" },
          callerInOnError(history, index),
          settled
        );
        const call = calls[started];

        if (call !== undefined && history.onError === "query, answered at once") {
          call.answered = true;
          write(key, entry, `again@${index}`, settled, true);
        }

        break;
      }

      case "set": {
        write(key, entry, `onError@${index}`, settled);
        break;
      }

      case "invalidate": {
        entry.invalidated = true;
        break;
      }

      case "remove": {
        drop(key, settled, "remove()");
        break;
      }

      case "clear": {
        clear(settled);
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

  const recordGcBypass = (entry: Entry) => {
    if (entry.data === undefined || entry.writtenAtElapsed === undefined) {
      return;
    }

    if (
      entry.fetchIndex !== undefined &&
      gcWait !== undefined &&
      elapsed >= entry.writtenAtElapsed + gcWait
    ) {
      reach.add("fetch defers gc");
    }

    if (
      entry.fetchIndex === undefined &&
      history.environment === "server" &&
      history.clientGcTime === "absent" &&
      history.definitionGcTime !== "absent" &&
      elapsed >= entry.writtenAtElapsed + Math.max(MIN_GC, history.definitionGcTime)
    ) {
      reach.add("server ignores definition gcTime");
    }
  };

  const recordExactGc = () => {
    const raw = rawGcTimeOf(history);

    if (Number.isNaN(raw) || raw < MIN_GC) {
      reach.add("gcTime clamped to 1s minimum");
    }

    if (raw > MAX_TIMER && raw !== Infinity) {
      reach.add("gcTime clamped to 2^31 - 1 maximum");
    }

    if (
      history.environment === "browser" &&
      history.definitionGcTime === "absent" &&
      history.clientGcTime === "absent"
    ) {
      reach.add("browser default gcTime is 5 minutes");
    }
  };

  const advance = (step: ActionOf<"advance">) => {
    now += step.ms;

    if (step.ms < 0) {
      return;
    }

    elapsed += step.ms;

    for (const [key, earlier] of cancelledCollections) {
      if (earlier.dueAt > elapsed) {
        continue;
      }

      const current = entries.get(key);

      if (current !== undefined && (current.dropAt === undefined || current.dropAt > elapsed)) {
        reach.add(
          `the collection that ${earlier.by} cancelled comes due after the entry is written again`
        );
      }

      cancelledCollections.delete(key);
    }

    // The garbage collector drops an entry that no fetch runs for, gcTime after it was last
    // written or fetched.
    for (const [key, entry] of entries) {
      recordGcBypass(entry);

      if (entry.fetchIndex === undefined && entry.dropAt !== undefined && entry.dropAt <= elapsed) {
        reach.add(entry.dropAt === elapsed ? "collected exactly at gcTime" : "collected");

        if (entry.dropAt === elapsed) {
          recordExactGc();
        }

        if (history.environment === "server") {
          reach.add("server collects with finite client gcTime");
        }

        entries.delete(key);
      }
    }
  };

  for (const [index, step] of history.actions.entries()) {
    const settled: [number, string][] = [];
    const errors: [string, boolean, string][] = [];
    const reported: string[] = [];
    let callLaw: Law = WAITING;

    switch (step.kind) {
      case "query": {
        callLaw = query(step, index, settled);
        break;
      }

      case "respond": {
        respond(step, index, settled, errors);

        if (errors.length > 0) {
          handleError(step.id, index, settled, reported);
        }

        break;
      }

      case "set": {
        set(step, index, settled);
        break;
      }

      case "set and remove": {
        if (entries.get(step.id)?.fetchIndex !== undefined) {
          reach.add("set then remove during a fetch");
        }

        drop(step.id, settled, "remove()");
        break;
      }

      case "set definition": {
        setDefinition(index, settled);
        break;
      }

      case "invalidate": {
        callLaw = INVALIDATE;
        invalidate(step, index, settled);
        break;
      }

      case "remove": {
        if (entries.get(step.id)?.fetchIndex !== undefined) {
          reach.add("remove during a fetch");
        }

        drop(step.id, settled, "remove()");
        break;
      }

      case "clear": {
        clear(settled);
        break;
      }

      case "advance": {
        advance(step);
        break;
      }

      default: {
        break;
      }
    }

    callLaws.push(callLaw);

    const definitionGets: [number, string][] = [];

    for (const key of ["detail/0", "detail/1"] as const) {
      const value = entries.get(key)?.data?.value;

      if (value !== undefined) {
        definitionGets.push([inputOf(key), value]);
      }
    }

    steps.push({
      calls: ENTRY_KEYS.map((key) => {
        return calls.filter((call) => {
          return call.id === key;
        }).length;
      }),
      aborted: calls.flatMap((call, callIndex) => {
        return call.aborted ? [callIndex] : [];
      }),
      settled: settled.toSorted((a, b) => {
        return a[0] - b[0];
      }),
      errors,
      reported: reported.toSorted(),
      gets: ENTRY_KEYS.map((key) => {
        return entries.get(key)?.data?.value ?? null;
      }),
      definitionGets,
    });
  }

  return { steps, callLaws, settleLaws, reach: [...reach] };
}

interface Call {
  readonly id: EntryKey;
  readonly signal: AbortSignal;
  readonly client: QueryClient;
  readonly resolve: (value: string | undefined) => void;
  readonly reject: (error: Error) => void;
  answered: boolean;
}

async function flushMicrotasks(times = 30): Promise<void> {
  if (times > 0) {
    await Promise.resolve();
    await flushMicrotasks(times - 1);
  }
}

// The history names its own failures; undefined-result errors come from production; anything else
// stays distinct.
function messageOf(error: unknown): string {
  if (error instanceof Error && error.message.startsWith("fail@")) {
    return error.message;
  }

  if (error instanceof Error && error.message.includes("undefined")) {
    return "an undefined result";
  }

  return `unexpected ${String(error)}`;
}

function outcomeOf(error: unknown): string {
  if (error instanceof Error && error.name === "AbortError") {
    return "aborted";
  }

  return `error ${messageOf(error)}`;
}

interface DefinitionOptions {
  readonly fn: (input: 0 | 1, context: FnContext) => Promise<string | undefined>;
  staleTime?: number;
  gcTime?: number;
}

interface FnContext {
  readonly signal: AbortSignal;
  readonly client: QueryClient;
}

interface ClientQueries {
  staleTime?: number;
  gcTime?: number;
  readonly onError: (
    error: unknown,
    context: { readonly entry: QueryEntry; readonly hasData: boolean }
  ) => void;
}

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  let client: QueryClient | undefined;

  try {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0);
    const calls: Call[] = [];
    const outcomes = new Map<number, string>();
    const settledCallers = new Set<number>();
    const heard: [string, boolean, string][] = [];
    const reportedErrors: string[] = [];
    let current = 0;
    let answerAtOnce = false;

    const makeDefinition = (keyFor: (input: 0 | 1) => EntryKey): DefinitionOptions => {
      const options: DefinitionOptions = {
        fn: async (input, { signal, client: context }) => {
          const answered = answerAtOnce;
          const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
          calls.push({ id: keyFor(input), signal, client: context, resolve, reject, answered });

          return answered ? `again@${current}` : await promise;
        },
      };

      if (history.definitionStaleTime !== "absent") {
        options.staleTime = history.definitionStaleTime;
      }

      if (history.definitionGcTime !== "absent") {
        options.gcTime = history.definitionGcTime;
      }

      return options;
    };

    const queries = defineQueries("oracle-cache", {
      detail: makeDefinition((input) => {
        return input === 0 ? "detail/0" : "detail/1";
      }),
      summary: makeDefinition(() => {
        return "summary/0";
      }),
    });

    const otherQueries = defineQueries("oracle-other", {
      item: makeDefinition(() => {
        return "other/0";
      }),
    });

    const entryOf = (key: EntryKey): QueryEntry<string | undefined, 0 | 1> => {
      switch (key) {
        case "detail/0": {
          return queries.detail(0);
        }

        case "detail/1": {
          return queries.detail(1);
        }

        case "summary/0": {
          return queries.summary(0);
        }

        case "other/0": {
          return otherQueries.item(0);
        }

        default: {
          throw new Error("unexpected entry key");
        }
      }
    };

    vi.stubGlobal("window", history.environment === "browser" ? {} : undefined);
    vi.stubGlobal("reportError", (thrown: unknown) => {
      reportedErrors.push(thrown instanceof Error ? thrown.message : String(thrown));
    });

    const track = async (index: number, promise: Promise<string | undefined>) => {
      try {
        const value = await promise;
        outcomes.set(index, value === undefined ? "resolved" : `value ${value}`);
      } catch (error) {
        outcomes.set(index, outcomeOf(error));
      }
    };

    const handleError = (
      activeClient: QueryClient,
      entry: QueryEntry<string | undefined, 0 | 1>
    ) => {
      switch (history.onError) {
        case "throw": {
          throw new Error("onError@boom");
        }

        case "query":
        case "query, answered at once": {
          answerAtOnce = history.onError === "query, answered at once";
          void track(callerInOnError(history, current), activeClient.query(entry));
          answerAtOnce = false;
          break;
        }

        case "set": {
          activeClient.set(entry, `onError@${current}`);
          break;
        }

        case "invalidate": {
          void activeClient.invalidate(entry);
          break;
        }

        case "remove": {
          activeClient.remove(entry);
          break;
        }

        case "clear": {
          activeClient.clear();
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

    const clientQueries: ClientQueries = {
      onError: (error, { entry, hasData }) => {
        const described = describeScope(entry);
        heard.push([
          messageOf(error),
          hasData,
          `${described.namespace}/${String(described.definition)}/${String(described.input)}`,
        ]);

        const failed = ENTRY_KEYS.find((key) => {
          return describeEntryKey(key) === heard.at(-1)?.[2];
        });

        if (client !== undefined && failed !== undefined) {
          handleError(client, entryOf(failed));
        }
      },
    };

    if (history.clientStaleTime !== "absent") {
      clientQueries.staleTime = history.clientStaleTime;
    }

    if (history.clientGcTime !== "absent") {
      clientQueries.gcTime = history.clientGcTime;
    }

    const activeClient = createTestClient({ queries: clientQueries });
    client = activeClient;

    const invalidate = async (scope: Scope): Promise<undefined> => {
      switch (scope) {
        case "entry 0": {
          await activeClient.invalidate(queries.detail(0));
          break;
        }

        case "entry 1": {
          await activeClient.invalidate(queries.detail(1));
          break;
        }

        case "definition": {
          await activeClient.invalidate(queries.detail);
          break;
        }

        case "namespace": {
          await activeClient.invalidate(queries);
          break;
        }

        case "all": {
          await activeClient.invalidate();
          break;
        }

        default: {
          break;
        }
      }
    };

    const answer = (index: number, step: Extract<Action, { kind: "respond" }>) => {
      const call = calls.find((candidate) => {
        return candidate.id === step.id && !candidate.answered;
      });

      if (call === undefined) {
        return;
      }

      call.answered = true;

      if (step.answer === "fail") {
        call.reject(new Error(`fail@${index}`));

        return;
      }

      if (step.answer === "ok, and set the other entry") {
        call.client.set(entryOf(otherEntryOf(step.id)), `push@${index}`);
      }

      call.resolve(step.answer === "undefined" ? undefined : `fn@${index}`);
    };

    await inOrder(history.actions.entries(), async ([index, step]) => {
      current = index;
      const beforeHeard = heard.length;
      const beforeReported = reportedErrors.length;

      switch (step.kind) {
        case "query": {
          const entry = entryOf(step.id);
          void track(
            index,
            activeClient.query(
              step.staleTime === "none" ? entry : { ...entry, staleTime: step.staleTime }
            )
          );
          break;
        }

        case "respond": {
          answer(index, step);
          break;
        }

        case "set": {
          const entry = entryOf(step.id);

          if (step.form === "updater") {
            activeClient.set(entry, (old, { input }) => {
              return `${String(old)}~${index}/${input}`;
            });
          } else if (step.form === "updater undefined") {
            activeClient.set(entry, (): string | undefined => {
              return undefined;
            });
          } else {
            activeClient.set(entry, step.form === "value" ? `set@${index}` : undefined);
          }

          break;
        }

        case "set and remove": {
          const entry = entryOf(step.id);
          activeClient.set(entry, `set@${index}`);
          activeClient.remove(entry);
          break;
        }

        case "set definition": {
          activeClient.set(queries.detail, (old, { input }) => {
            return `${String(old)}+${index}/${input}`;
          });
          break;
        }

        case "invalidate": {
          void track(index, invalidate(step.scope));
          break;
        }

        case "remove": {
          activeClient.remove(entryOf(step.id));
          break;
        }

        case "clear": {
          activeClient.clear();
          break;
        }

        case "advance": {
          if (step.ms < 0) {
            vi.setSystemTime(Date.now() + step.ms);
          } else {
            vi.advanceTimersByTime(step.ms);
          }

          break;
        }

        default: {
          break;
        }
      }

      await flushMicrotasks();

      const settled = [...outcomes]
        .filter(([caller]) => {
          return !settledCallers.has(caller);
        })
        .toSorted((a, b) => {
          return a[0] - b[0];
        });

      for (const [caller] of settled) {
        settledCallers.add(caller);
      }

      const definitionGets = activeClient
        .get(queries.detail)
        .map(([entry, value]) => {
          const { input } = describeScope(entry);

          return [Number(input), value ?? ""] as const;
        })
        .toSorted((a, b) => {
          return a[0] - b[0];
        });

      observe("step", {
        calls: ENTRY_KEYS.map((key) => {
          return calls.filter((call) => {
            return call.id === key;
          }).length;
        }),
        aborted: calls.flatMap((call, callIndex) => {
          return call.signal.aborted ? [callIndex] : [];
        }),
        settled,
        errors: heard.slice(beforeHeard),
        reported: reportedErrors.slice(beforeReported).toSorted(),
        gets: ENTRY_KEYS.map((key) => {
          return activeClient.get(entryOf(key)) ?? null;
        }),
        definitionGets,
      });
    });
  } catch (error) {
    observe("crash", String(error));
  } finally {
    client?.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}

// The checks: each law reports the first step whose part it owns differs.

function isStep(value: unknown): value is Step {
  return typeof value === "object" && value !== null;
}

function stepsOf(observations: readonly Observation[]): Step[] {
  return observations.flatMap((observation) => {
    return observation.checkpoint === "step" && isStep(observation.value)
      ? [observation.value]
      : [];
  });
}

function checkLaw(law: Law) {
  return (_: History, observations: readonly Observation[], expected: Expected): Verdict => {
    const crash = observations.find((observation) => {
      return observation.checkpoint === "crash";
    });

    if (crash !== undefined) {
      return differs("crash", law, crash.value, undefined, "production threw") ?? pass;
    }

    const actual = stepsOf(observations);

    for (const [index, owed] of expected.steps.entries()) {
      const step = actual[index];

      const parts: [boolean, keyof Step, unknown, string][] = [
        [law === STAYS, "gets", owed.gets, "client.get"],
        [law === STAYS, "definitionGets", owed.definitionGets, "client.get(definition)"],
        [law === ONE_FETCH, "aborted", owed.aborted, "aborted fetches"],
        [law === WAITING, "errors", owed.errors, "what queries.onError heard"],
        [expected.callLaws[index] === law, "calls", owed.calls, "fn calls"],
      ];

      for (const [mine, key, value, what] of parts) {
        const verdict = mine
          ? differs("step", law, step?.[key], value, `${what} after action ${index}`)
          : undefined;

        if (verdict !== undefined) {
          return verdict;
        }
      }

      if (law === WAITING) {
        const reportVerdict = differs(
          "step",
          law,
          step?.reported,
          owed.reported,
          `reported errors after action ${index}`
        );

        if (reportVerdict !== undefined) {
          return reportVerdict;
        }
      }

      const owns = ([caller]: readonly [number, string]) => {
        return (expected.settleLaws.get(caller) ?? WAITING) === law;
      };

      const verdict = differs(
        "step",
        law,
        step?.settled.filter(owns),
        owed.settled.filter(owns),
        `callers settled after action ${index}`
      );

      if (verdict !== undefined) {
        return verdict;
      }
    }

    return (
      differs("step", law, actual.length, expected.steps.length, "the number of steps") ?? pass
    );
  };
}

const STATES = [
  "fresh data returned",
  "exactly staleTime old",
  "NaN staleTime",
  "joined a fetch",
  "set during a fetch",
  "set then remove during a fetch",
  "invalidate during a fetch",
  "remove during a fetch",
  "clear during a fetch",
  "a refetch failed with data",
  'onError did "throw" with an entry without data',
  'onError did "query" with an entry without data',
  'onError did "query, answered at once" with an entry without data',
  'onError did "set" with an entry without data',
  'onError did "invalidate" with an entry without data',
  'onError did "remove" with an entry without data',
  'onError did "clear" with an entry without data',
  "invalidated within staleTime",
  "set undefined",
  "set undefined on absent entry",
  "updater returned undefined",
  "set by definition",
  "an updater on an entry",
  "fn returned undefined",
  "fn set another entry",
  "fn set another entry after clear()",
  "collected",
  "collected exactly at gcTime",
  "gcTime clamped to 1s minimum",
  "gcTime clamped to 2^31 - 1 maximum",
  "browser default gcTime is 5 minutes",
  "server ignores definition gcTime",
  "server collects with finite client gcTime",
  "fetch defers gc",
  "the collection that remove() cancelled comes due after the entry is written again",
  "the collection that clear() cancelled comes due after the entry is written again",
  "the clock goes back",
] as const;

function base(
  history: History,
  actions: readonly Action[],
  changes: Partial<History> = {}
): History {
  return {
    ...history,
    environment: "server",
    clientStaleTime: 60_000,
    definitionStaleTime: "absent",
    clientGcTime: "absent",
    definitionGcTime: "absent",
    onError: "nothing",
    actions,
    ...changes,
  };
}

const constructed = [
  {
    name: "set, then query within staleTime",
    enters: ["fresh data returned"],
    build: (history: History): History => {
      return base(history, [
        { kind: "set", id: "detail/0", form: "value" },
        { kind: "advance", ms: 59_999 },
        { kind: "query", id: "detail/0", staleTime: "none" },
      ]);
    },
  },
  {
    name: "set, then query exactly staleTime later",
    enters: ["exactly staleTime old"],
    build: (history: History): History => {
      return base(history, [
        { kind: "set", id: "detail/0", form: "value" },
        { kind: "advance", ms: 1000 },
        { kind: "query", id: "detail/0", staleTime: 1000 },
        { kind: "respond", id: "detail/0", answer: "ok" },
      ]);
    },
  },
  {
    name: "a NaN staleTime on the call",
    enters: ["NaN staleTime"],
    build: (history: History): History => {
      return base(history, [
        { kind: "set", id: "detail/1", form: "value" },
        { kind: "query", id: "detail/1", staleTime: Number.NaN },
        { kind: "respond", id: "detail/1", answer: "ok" },
      ]);
    },
  },
  {
    name: "two queries on one fetch",
    enters: ["joined a fetch"],
    build: (history: History): History => {
      return base(history, [
        { kind: "query", id: "detail/0", staleTime: "none" },
        { kind: "query", id: "detail/0", staleTime: 0 },
        { kind: "respond", id: "detail/0", answer: "ok" },
      ]);
    },
  },
  {
    name: "set while a query waits",
    enters: ["set during a fetch"],
    build: (history: History): History => {
      return base(history, [
        { kind: "query", id: "detail/1", staleTime: "none" },
        { kind: "set", id: "detail/1", form: "value" },
        { kind: "respond", id: "detail/1", answer: "ok" },
      ]);
    },
  },
  {
    name: "set then remove while a query waits",
    enters: ["set then remove during a fetch"],
    build: (history: History): History => {
      return base(history, [
        { kind: "query", id: "detail/0", staleTime: "none" },
        { kind: "set and remove", id: "detail/0" },
      ]);
    },
  },
  {
    name: "invalidate while a query waits",
    enters: ["invalidate during a fetch"],
    build: (history: History): History => {
      return base(history, [
        { kind: "query", id: "detail/0", staleTime: "none" },
        { kind: "invalidate", scope: "definition" },
        { kind: "respond", id: "detail/0", answer: "ok" },
        { kind: "respond", id: "detail/0", answer: "ok" },
      ]);
    },
  },
  {
    name: "invalidate scopes distinguish definition, namespace, and all",
    enters: ["invalidated within staleTime", "invalidate during a fetch"],
    build: (history: History): History => {
      return base(history, [
        { kind: "set", id: "detail/0", form: "value" },
        { kind: "set", id: "summary/0", form: "value" },
        { kind: "set", id: "other/0", form: "value" },
        { kind: "invalidate", scope: "definition" },
        { kind: "query", id: "detail/0", staleTime: "none" },
        { kind: "query", id: "summary/0", staleTime: "none" },
        { kind: "query", id: "other/0", staleTime: "none" },
        { kind: "invalidate", scope: "namespace" },
        { kind: "query", id: "summary/0", staleTime: "none" },
        { kind: "query", id: "other/0", staleTime: "none" },
        { kind: "invalidate", scope: "all" },
        { kind: "query", id: "other/0", staleTime: "none" },
      ]);
    },
  },
  {
    name: "remove while a query waits",
    enters: ["remove during a fetch"],
    build: (history: History): History => {
      return base(history, [
        { kind: "query", id: "detail/0", staleTime: "none" },
        { kind: "remove", id: "detail/0" },
        { kind: "respond", id: "detail/0", answer: "ok" },
      ]);
    },
  },
  {
    name: "clear while a query waits, then its fn sets the other entry",
    enters: ["clear during a fetch", "fn set another entry after clear()"],
    build: (history: History): History => {
      return base(history, [
        { kind: "query", id: "detail/1", staleTime: "none" },
        { kind: "invalidate", scope: "all" },
        { kind: "clear" },
        { kind: "respond", id: "detail/1", answer: "ok, and set the other entry" },
      ]);
    },
  },
  {
    name: "an invalidated entry fails to refetch, then is queried again",
    enters: ["a refetch failed with data", "invalidated within staleTime"],
    build: (history: History): History => {
      return base(history, [
        { kind: "set", id: "detail/0", form: "value" },
        { kind: "invalidate", scope: "entry 0" },
        { kind: "query", id: "detail/0", staleTime: "none" },
        { kind: "respond", id: "detail/0", answer: "fail" },
        { kind: "query", id: "detail/0", staleTime: "none" },
      ]);
    },
  },
  {
    name: "a throwing queries.onError reports the error without changing the fetch outcome",
    enters: ['onError did "throw" with an entry without data'],
    build: (history: History): History => {
      return base(
        history,
        [
          { kind: "query", id: "detail/0", staleTime: "none" },
          { kind: "respond", id: "detail/0", answer: "fail" },
        ],
        { onError: "throw" }
      );
    },
  },
  ...(["query", "query, answered at once", "set", "invalidate", "remove", "clear"] as const).map(
    (onError) => {
      return {
        name: `queries.onError does "${onError}" while a caller waits for the error`,
        enters: [`onError did "${onError}" with an entry without data`] as const,
        build: (history: History): History => {
          return base(
            history,
            [
              { kind: "query", id: "detail/0", staleTime: "none" },
              { kind: "respond", id: "detail/0", answer: "fail" },
            ],
            { onError }
          );
        },
      };
    }
  ),
  {
    name: "set undefined while a query waits, and on an absent entry",
    enters: ["set undefined", "set undefined on absent entry", "updater returned undefined"],
    build: (history: History): History => {
      return base(history, [
        { kind: "set", id: "detail/1", form: "undefined" },
        { kind: "invalidate", scope: "definition" },
        { kind: "set", id: "detail/0", form: "value" },
        { kind: "query", id: "detail/0", staleTime: 0 },
        { kind: "set", id: "detail/0", form: "undefined" },
        { kind: "set", id: "detail/0", form: "updater undefined" },
        { kind: "respond", id: "detail/0", answer: "ok" },
      ]);
    },
  },
  {
    name: "updaters on the definition and on an entry",
    enters: ["set by definition", "an updater on an entry"],
    build: (history: History): History => {
      return base(history, [
        { kind: "set", id: "detail/1", form: "updater" },
        { kind: "set", id: "detail/1", form: "value" },
        { kind: "set", id: "summary/0", form: "value" },
        { kind: "query", id: "detail/0", staleTime: "none" },
        { kind: "set definition" },
        { kind: "respond", id: "detail/0", answer: "ok" },
        { kind: "set definition" },
        { kind: "set", id: "detail/0", form: "updater" },
      ]);
    },
  },
  {
    name: "fn returns undefined, then sets the other entry",
    enters: ["fn returned undefined", "fn set another entry"],
    build: (history: History): History => {
      return base(history, [
        { kind: "query", id: "detail/0", staleTime: "none" },
        { kind: "respond", id: "detail/0", answer: "undefined" },
        { kind: "query", id: "detail/0", staleTime: "none" },
        { kind: "respond", id: "detail/0", answer: "ok, and set the other entry" },
      ]);
    },
  },
  {
    name: "the clock goes back after a write, then a query with staleTime 0",
    enters: ["the clock goes back"],
    build: (history: History): History => {
      return base(history, [
        { kind: "set", id: "detail/0", form: "value" },
        { kind: "advance", ms: -5000 },
        { kind: "query", id: "detail/0", staleTime: 0 },
        { kind: "respond", id: "detail/0", answer: "ok" },
      ]);
    },
  },
  {
    name: "a browser drops an entry a gcTime after its write",
    enters: ["collected", "collected exactly at gcTime"],
    build: (history: History): History => {
      return base(
        history,
        [
          { kind: "set", id: "detail/0", form: "value" },
          { kind: "advance", ms: 999 },
          { kind: "set", id: "detail/1", form: "value" },
          { kind: "advance", ms: 1000 },
          { kind: "advance", ms: 1000 },
        ],
        { environment: "browser", clientGcTime: Number.NaN, definitionGcTime: 2000 }
      );
    },
  },
  {
    name: "gcTime below 1 second is clamped to 1 second",
    enters: ["gcTime clamped to 1s minimum"],
    build: (history: History): History => {
      return base(
        history,
        [
          { kind: "set", id: "detail/0", form: "value" },
          { kind: "advance", ms: 999 },
          { kind: "advance", ms: 1 },
        ],
        { environment: "browser", clientGcTime: 0, definitionGcTime: "absent" }
      );
    },
  },
  {
    name: "gcTime above 2^31 - 1 is clamped to 2^31 - 1",
    enters: ["gcTime clamped to 2^31 - 1 maximum"],
    build: (history: History): History => {
      return base(
        history,
        [
          { kind: "set", id: "detail/0", form: "value" },
          { kind: "advance", ms: MAX_TIMER - 1 },
          { kind: "advance", ms: 1 },
        ],
        { environment: "browser", clientGcTime: 2 ** 40, definitionGcTime: "absent" }
      );
    },
  },
  {
    name: "browser default gcTime is 5 minutes",
    enters: ["browser default gcTime is 5 minutes"],
    build: (history: History): History => {
      return base(
        history,
        [
          { kind: "set", id: "detail/0", form: "value" },
          { kind: "advance", ms: 299_999 },
          { kind: "advance", ms: 1 },
        ],
        { environment: "browser", clientGcTime: "absent", definitionGcTime: "absent" }
      );
    },
  },
  {
    name: "server ignores definition gcTime",
    enters: ["server ignores definition gcTime"],
    build: (history: History): History => {
      return base(
        history,
        [
          { kind: "set", id: "detail/0", form: "value" },
          { kind: "advance", ms: 300_000 },
        ],
        { environment: "server", clientGcTime: "absent", definitionGcTime: 2000 }
      );
    },
  },
  {
    name: "server collects with finite client gcTime",
    enters: ["server collects with finite client gcTime"],
    build: (history: History): History => {
      return base(
        history,
        [
          { kind: "set", id: "detail/0", form: "value" },
          { kind: "advance", ms: 999 },
          { kind: "advance", ms: 1 },
        ],
        { environment: "server", clientGcTime: 1000, definitionGcTime: 2000 }
      );
    },
  },
  {
    name: "a running fetch defers garbage collection until it ends",
    enters: ["fetch defers gc"],
    build: (history: History): History => {
      return base(
        history,
        [
          { kind: "set", id: "detail/0", form: "value" },
          { kind: "advance", ms: 999 },
          { kind: "query", id: "detail/0", staleTime: 0 },
          { kind: "advance", ms: 1000 },
          { kind: "respond", id: "detail/0", answer: "ok" },
          { kind: "advance", ms: 999 },
          { kind: "advance", ms: 1 },
        ],
        { environment: "browser", clientGcTime: 1000, definitionGcTime: "absent" }
      );
    },
  },
  ...(
    [
      ["remove()", { kind: "remove", id: "detail/0" }],
      ["clear()", { kind: "clear" }],
    ] as const
  ).map(([by, dropAction]) => {
    return {
      name: `an entry written again after ${by} outlives the collection that ${by} cancelled`,
      enters: [
        `the collection that ${by} cancelled comes due after the entry is written again`,
        "collected exactly at gcTime",
      ],
      build: (history: History): History => {
        return base(
          history,
          [
            { kind: "set", id: "detail/0", form: "value" },
            { kind: "advance", ms: 999 },
            dropAction,
            { kind: "set", id: "detail/0", form: "value" },
            { kind: "advance", ms: 1 },
            { kind: "advance", ms: 999 },
          ],
          { environment: "browser", clientGcTime: 1000, definitionGcTime: "absent" }
        );
      },
    };
  }),
] as const;

function historiesFor() {
  return { arbitrary: histories, states: STATES, runs: 100, fixedSeeds: [20_261_210], constructed };
}

function corruptStep(
  trace: readonly Observation[],
  index: number,
  change: (step: unknown) => unknown
): readonly Observation[] {
  let seen = -1;

  return trace.map((observation) => {
    if (observation.checkpoint !== "step") {
      return observation;
    }

    seen += 1;

    return seen === index ? { ...observation, value: change(observation.value) } : observation;
  });
}

function withField<K extends keyof Step>(step: unknown, key: K, value: Step[K]): unknown {
  return isStep(step) ? { ...step, [key]: value } : step;
}

oracleProperty({
  id: "query-client/fresh-data",
  law: {
    statement:
      "For every entry with data that is not invalidated, client.query returns that data without calling fn while the data is younger than the staleTime of the call, else of the definition, else of the client (0 when none is given, NaN as 0), data from a later time than now counting as just written, and fetches otherwise; so staleTime 0 always fetches.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-07: data within its staleTime is returned without a fetch, and the most specific staleTime applies. NaN counts as 0, so a miscalculated staleTime causes a fetch and does not keep old data. Decision by nkfr26 (GitHub nkfr26), 2026-12-10: data from a later time has age 0, so neither a server clock ahead of the browser's nor a clock that went back keeps staleTime 0 from fetching.",
    limits:
      "Time moves in steps of 0, 1, 999, 1000, 59 999, 60 000, 299 999, 300 000, and 2^31 - 2 ms, and the wall clock goes back by 5 seconds; staleTimes are 0, 1000, 60 000, NaN, and Infinity.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkLaw(FRESH),
  calibrations: [
    {
      name: "fresh data fetches again",
      law: FRESH,
      history: { constructed: "set, then query within staleTime" },
      corrupt: (trace) => {
        return corruptStep(trace, 2, (step) => {
          return withField(step, "calls", [1, 0, 0, 0]);
        });
      },
    },
  ],
  owns: ["src/core/query-client.ts#createQueryClient"],
});

oracleProperty({
  id: "query-client/one-fetch",
  law: {
    statement:
      "For every call of client.query that needs data while a fetch of its entry runs, fn is not called again, and the caller waits on that fetch; set, invalidate, remove, and clear() end the running fetch and abort its signal, received data ends a running fetch of a next page, and nothing else aborts it.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-29: received data ends a running fetch of a next page, because its result would add a page to pages that the data replaced. Decision by nkfr26 (GitHub nkfr26), 2026-12-07: an entry has at most one running fetch, because a late response would overwrite a newer one. Apart from that, only invalidate, set, remove, and clear() end it. Hiding a component does not end it, because React does not tell the library that a component suspended before its mount is gone.",
    limits:
      "Four entries across three definitions and two namespaces. No data is received here: tests/react/infinite.oracle.test.tsx checks what it does to the fetch of a next page, and tests/react/ssr-transfer.oracle.test.tsx what it does to other fetches.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkLaw(ONE_FETCH),
  calibrations: [
    {
      name: "a second query starts a second fetch",
      law: ONE_FETCH,
      history: { constructed: "two queries on one fetch" },
      corrupt: (trace) => {
        return corruptStep(trace, 1, (step) => {
          return withField(step, "calls", [2, 0, 0, 0]);
        });
      },
    },
    {
      name: "set leaves the fetch's signal unaborted",
      law: ONE_FETCH,
      history: { constructed: "set while a query waits" },
      corrupt: (trace) => {
        return corruptStep(trace, 1, (step) => {
          return withField(step, "aborted", []);
        });
      },
    },
  ],
  owns: ["src/core/query-client.ts#createQueryClient"],
});

oracleProperty({
  id: "query-client/waiting-callers",
  law: {
    statement:
      "For every caller of client.query that waits on a fetch, the fetch's result settles it; a set of the entry resolves it with the written value unless a synchronous remove drops the entry before client.query resumes (in which case it rejects, C14), an invalidate resolves it with the next fetch's result, remove and clear() reject it, and a failed fetch, an undefined result included, rejects it with the fetch's error, which queries.onError hears once with whether the entry had data (if queries.onError throws, the error is reported to reportError without changing the fetch outcome).",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-04: a caller that waits gets the written value after set, the next result after invalidate, and a rejection after remove, clear(), or a failure. An undefined result is a failure, because undefined means no data in the cache. queries.onError receives each failure with hasData.",
    limits: "A removed entry has no component, so remove drops it and the caller is rejected.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkLaw(WAITING),
  calibrations: [
    {
      name: "a caller gets the dropped fetch's result after set",
      law: WAITING,
      history: { constructed: "set while a query waits" },
      corrupt: (trace) => {
        return corruptStep(trace, 1, (step) => {
          return withField(step, "settled", [[0, "value fn@2"]]);
        });
      },
    },
    {
      name: "a caller is aborted because queries.onError invalidated the failed entry",
      law: WAITING,
      history: {
        constructed: 'queries.onError does "invalidate" while a caller waits for the error',
      },
      corrupt: (trace) => {
        return corruptStep(trace, 1, (step) => {
          return withField(step, "settled", [[0, "aborted"]]);
        });
      },
    },
    {
      name: "onError hears that an entry with data had none",
      law: WAITING,
      history: { constructed: "an invalidated entry fails to refetch, then is queried again" },
      corrupt: (trace) => {
        return corruptStep(trace, 3, (step) => {
          return withField(step, "errors", [["fail@3", false, "oracle-cache/detail/0"]]);
        });
      },
    },
  ],
  owns: ["src/core/query-client.ts#createQueryClient"],
});

oracleProperty({
  id: "query-client/invalidate",
  law: {
    statement:
      "For every invalidated entry in the requested scope (entry, definition, namespace, or all), client.query fetches even within staleTime until new data is written, also after a failed refetch; a running fetch starts again; and the promise of client.invalidate resolves once the fetches it started end, and never rejects.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-04: invalidated data stays stale until new data is written, also after a failed refetch. invalidate starts a running fetch again, because the server may have answered it before the change. The promise of invalidate never rejects, because a rejection inside a transition replaces the screen with the Error Boundary.",
    limits:
      "No component shows an entry, so invalidate starts a fetch only for an entry whose fetch runs.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkLaw(INVALIDATE),
  calibrations: [
    {
      name: "an invalidated entry within staleTime is served from the cache",
      law: INVALIDATE,
      history: { constructed: "an invalidated entry fails to refetch, then is queried again" },
      corrupt: (trace) => {
        return corruptStep(trace, 4, (step) => {
          return withField(step, "calls", [1, 0, 0, 0]);
        });
      },
    },
  ],
  owns: ["src/core/query-client.ts#createQueryClient"],
});

oracleProperty({
  id: "query-client/data-stays",
  law: {
    statement:
      "For every sequence of calls, client.get (by entry or by definition) returns the data last written by a fetch, by set (an updater gets the entry's data and input), or by a fetch's context.client.set unless clear() ran since that fetch started; a failed fetch, an invalidate, set(entry, undefined), and an updater returning undefined keep it (and set(entry, undefined) on an absent entry creates no entry); remove of an entry that no component shows and clear() drop it; and on a browser, an entry that no fetch runs for is dropped gcTime after its last write or fetch end (the definition's gcTime first, NaN as 0, at least 1 second, at most 2^31 - 1 ms, default 5 minutes), never on a server unless the client sets gcTime.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-07: only clear() removes data that a component shows. The cache drops other data gcTime after its last write or fetch. The default in a browser is 5 minutes. The minimum is 1 second, so that a suspended component finds the data it fetched. A server ignores the gcTime of definitions, because its timer would run after the request ends.",
    limits:
      "Only entries that no component shows; values are strings so structural sharing (replaceEqualDeep) and development freezing (freezeInDevelopment) are not exercised here; the garbage collection of data received from the server is in tests/react/ssr-transfer.oracle.test.tsx.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkLaw(STAYS),
  calibrations: [
    {
      name: "a failed refetch drops the data",
      law: STAYS,
      history: { constructed: "an invalidated entry fails to refetch, then is queried again" },
      corrupt: (trace) => {
        return corruptStep(trace, 3, (step) => {
          return withField(step, "gets", [null, null, null, null]);
        });
      },
    },
    {
      name: "an entry outlives its gcTime",
      law: STAYS,
      history: { constructed: "a browser drops an entry a gcTime after its write" },
      corrupt: (trace) => {
        return corruptStep(trace, 4, (step) => {
          return withField(step, "gets", ["set@0", "set@2", null, null]);
        });
      },
    },
  ],
  owns: ["src/core/query-client.ts#createQueryClient"],
});
