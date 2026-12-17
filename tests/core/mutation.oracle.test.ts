/*
This oracle owns what a mutation does once it is called through `client.mutate()`: the result it
resolves or rejects with, what `updates` writes, which entries it invalidates, which refetches it
waits for before it settles, and which errors of the app's functions it reports. It owns
`src/core/define-mutation.ts#defineMutation`, with the client's writes and invalidations it calls
(`src/core/query-client.ts#createQueryClient`).

```ts
await client.mutate(addTodo, { input }); // → { success: true, data } once the awaited refetches end
await client.mutate(failing); // → { success: false, error: toError(error) }, definition's toError first
// invalidates absent → every entry but those of a definition with staleTime: Infinity
// updates: ({ set, remove }) → those entries are written or removed, and not invalidated
// awaits: [] → settles without waiting for the refetches it started
```

When does a mutation settle? Not when its `fn` does: after a success it invalidates, and it waits
for the refetches it started, unless `awaits` leaves them out. A refetch that fails still lets it
settle as a success.

Three parts decide every observation. The result: `fn`'s value, or its error converted by the
first `toError` given. The scope: after a success and with no `clear()` since the call, `updates`
writes and removes, then the invalidate covers `invalidates`, or every entry but those of a
definition with `staleTime: Infinity`, minus what `updates` touched; an entry with a running fetch
refetches. The wait: the mutation settles when `fn` has settled and every refetch it awaits, those
in `awaits` or all of them, has ended.

The laws, from SPEC.md, "ミューテーション", "ミューテーションのエラー", and "アプリが渡した関数の例外":

- Result. For every outcome of `fn`, `client.mutate` resolves with `{ success: true, data }`, or
  with `{ success: false, error }` where `error` comes from the definition's `toError`, else the
  client's, else the default conversion; and rejects with `fn`'s own error when the chosen
  `toError` throws ("定義に書いたミューテーションでは、mutations.toError の代わりに、定義の toError
  を使う"; "toError が throw すると…元のエラーのまま"; the default conversion in "Register").
- Writes. For every success with no `clear()` since the call, `updates`' `set` writes its value and
  `remove` drops the entry; a failure, or a `clear()` before `fn` settles, writes nothing
  ("updates でキャッシュのデータを書き換え、エントリを消す"; "呼び出した後に client.clear() した場合、
  ミューテーションはその時点から先、キャッシュに何もしない").
- Scope. For every such success, the entries invalidated are those in `invalidates`, or every entry
  but those of a definition with `staleTime: Infinity` when it is absent or throws, minus those
  `updates` wrote or removed; an invalidated entry with a running fetch refetches ("既定ですべての
  エントリを invalidate する"; "定義に staleTime: Infinity を書いたクエリのエントリは、既定の
  invalidate (すべて) から外れる"; "書いたエントリと消したエントリは invalidate から外れる").
- Wait. For every call, the mutation settles once `fn` has settled and the refetches in `awaits`,
  or all it started, have ended, whether they succeed or fail, or `clear()` ends them ("待つのは
  awaits の範囲…awaits を書かなければすべてを待つ"; "再取得に失敗しても、ミューテーションは成功の
  まま").
- Reports. For every `updates`, `invalidates`, or `awaits` function that throws, its error is
  reported once; when `updates` throws, writes made before it threw stay and are excluded while
  invalidations fall back to the default invalidate (skipping `invalidates`); when `invalidates`
  throws, invalidations fall back to the default invalidate; when `awaits` throws, every started
  refetch is awaited ("updates、関数で書いた invalidates | ミューテーションは成功のまま、既定の
  invalidate (すべて) に戻す"; "関数で書いた awaits | 始めた再取得をすべて待つ").

How the oracle knows: the model steps the call through `fn`'s settling, the server's answers, and
`clear()`, and predicts after each step (and right after `fn` settles if the history did not settle
it earlier) whether the mutation settled and how, how many fetches each entry started, each entry's
current data, and what was reported; at the end it predicts the final result, fetch counts, reports,
data, and whether each entry is stale. The driver calls the real client with an `fn` whose outcome
the history decides and query fetches it answers in order, catches reports through `reportError`,
and finds stale entries by querying each with `staleTime: Infinity`, which fetches only invalidated
or missing data.

Limits: `optimistic` is not passed (`client.mutate` takes none; optimistic layers belong to a React
oracle); no component shows an entry, so only entries with a running fetch refetch; one mutation at
a time; data received from the server is not in the cache.
*/

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";
import { vi } from "vite-plus/test";

import { createQueryClient, defineMutation, defineQueries } from "../../src/index.ts";
import type {
  MutationDefinition,
  MutationResult,
  QueryClient,
  QueryClientOptions,
  QueryEntry,
  QueryScope,
} from "../../src/index.ts";
import { inOrder } from "../support/in-order.ts";

// ---------------------------------------------------------------------------------------------
// Histories

type Key = "a1" | "a2" | "labels";

const KEYS = ["a1", "a2", "labels"] as const;

interface Start {
  readonly data: boolean;
  readonly fetching: boolean;
}

type Invalidates =
  | "absent"
  | "none"
  | "definition a"
  | "entry a1"
  | "labels"
  | "function: a2"
  | "function throws";

type Awaits = "absent" | "none" | "definition a" | "labels" | "function: a" | "function throws";

type Updates =
  | "absent"
  | "set a1"
  | "set a1 undefined"
  | "remove a2"
  | "updater on a"
  | "throws after set a1";

type Outcome = "ok" | "Error" | "object" | "string" | "null-prototype object";

type ToErrorSetup = "absent" | "returns" | "throws";

type Step =
  | { readonly kind: "fn settles" }
  | { readonly kind: "answer"; readonly key: Key; readonly ok: boolean }
  | { readonly kind: "clear" };

interface History {
  readonly starts: readonly Start[];
  readonly clientStaleTime: number;
  readonly invalidates: Invalidates;
  readonly awaits: Awaits;
  readonly updates: Updates;
  readonly outcome: Outcome;
  readonly definitionToError: ToErrorSetup;
  readonly clientToError: ToErrorSetup;
  readonly form: "options" | "function";
  // Whether the call passes { input: "x" }, or leaves the call object out.
  readonly call: "input" | "omitted";
  readonly steps: readonly Step[];
}

const key = fc.constantFrom<Key>(...KEYS);

const histories: fc.Arbitrary<History> = fc.record({
  starts: fc.array(fc.record({ data: fc.boolean(), fetching: fc.boolean() }), {
    minLength: KEYS.length,
    maxLength: KEYS.length,
  }),
  clientStaleTime: fc.constantFrom<number>(60_000, Infinity),
  invalidates: fc.constantFrom<Invalidates>(
    "absent",
    "absent",
    "none",
    "definition a",
    "entry a1",
    "labels",
    "function: a2",
    "function throws"
  ),
  awaits: fc.constantFrom<Awaits>(
    "absent",
    "absent",
    "none",
    "definition a",
    "labels",
    "function: a",
    "function throws"
  ),
  updates: fc.constantFrom<Updates>(
    "absent",
    "absent",
    "set a1",
    "set a1 undefined",
    "remove a2",
    "updater on a",
    "throws after set a1"
  ),
  outcome: fc.constantFrom<Outcome>(
    "ok",
    "ok",
    "ok",
    "Error",
    "object",
    "string",
    "null-prototype object"
  ),
  definitionToError: fc.constantFrom<ToErrorSetup>("absent", "absent", "returns", "throws"),
  clientToError: fc.constantFrom<ToErrorSetup>("absent", "absent", "returns", "throws"),
  form: fc.constantFrom("options" as const, "function" as const),
  call: fc.constantFrom("input" as const, "omitted" as const),
  steps: fc.array(
    fc.oneof(
      { weight: 2, arbitrary: fc.record({ kind: fc.constant("fn settles" as const) }) },
      {
        weight: 4,
        arbitrary: fc.record({ kind: fc.constant("answer" as const), key, ok: fc.boolean() }),
      },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant("clear" as const) }) }
    ),
    { maxLength: 8 }
  ),
});

// ---------------------------------------------------------------------------------------------
// The model

const RESULT = "result";
const WRITES = "writes";
const SCOPE = "scope";
const WAIT = "wait";
const REPORTS = "reports";

interface StepView {
  readonly outcome: string;
  readonly calls: readonly number[];
  readonly gets: readonly (string | null)[];
  readonly reported: readonly string[];
}

interface Expected {
  readonly steps: readonly StepView[];
  readonly outcome: string;
  readonly calls: readonly number[];
  readonly reported: readonly string[];
  readonly gets: readonly (string | null)[];
  readonly stale: readonly boolean[];
  readonly reach: readonly string[];
}

interface Held {
  data: string | undefined;
  invalidated: boolean;
  fetch: number | undefined;
}

function kindOf(outcome: Outcome): string {
  return outcome === "Error" ? "Error" : outcome;
}

// The result: fn's value, or its error converted by the first toError given.
function resultOf(history: History, input: string | undefined, reach: Set<string>): string {
  if (history.outcome === "ok") {
    return `ok done:${String(input)}`;
  }

  const chosen =
    history.definitionToError === "absent" ? history.clientToError : history.definitionToError;

  const from = history.definitionToError === "absent" ? "client" : "definition";

  if (chosen === "throws") {
    reach.add("toError throws");

    return `rejected ${history.outcome === "Error" ? "boom" : kindOf(history.outcome)} same`;
  }

  if (chosen === "returns") {
    reach.add(`${from} toError`);

    return `error ${from}:${kindOf(history.outcome)}`;
  }

  reach.add("the default conversion");

  // The default conversion: an Error as it is; another object only as the cause; a primitive
  // as the message.
  if (history.outcome === "Error") {
    return "error Error(boom) same cause none";
  }

  if (history.outcome === "string") {
    return "error Error(oops) cause string same";
  }

  return `error Error() cause ${kindOf(history.outcome)} same`;
}

type ScopeName = "definition a" | "entry a1" | "labels" | "entry a2";

type WaitName = "definition a" | "labels";

const SCOPE_KEYS: Readonly<Record<ScopeName, readonly Key[]>> = {
  "definition a": ["a1", "a2"],
  "entry a1": ["a1"],
  "entry a2": ["a2"],
  labels: ["labels"],
};

function matches(scope: ScopeName, entryKey: Key): boolean {
  return SCOPE_KEYS[scope].includes(entryKey);
}

// With no options, the definition can be the bare function.
function isBare(history: History): boolean {
  return (
    history.form === "function" &&
    history.invalidates === "absent" &&
    history.awaits === "absent" &&
    history.updates === "absent" &&
    history.definitionToError === "absent"
  );
}

// The scopes the invalidate names; undefined when it falls back to everything but labels.
function scopesOf(
  history: History,
  input: string | undefined,
  reported: string[],
  reach: Set<string>
): ScopeName[] | undefined {
  switch (history.invalidates) {
    case "none": {
      return [];
    }

    case "definition a":
    case "entry a1":
    case "labels": {
      return [history.invalidates];
    }

    case "function: a2": {
      return [input === "x" ? "entry a2" : "entry a1"];
    }

    case "function throws": {
      reported.push("invalidates threw");
      reach.add("invalidates throws");

      return undefined;
    }

    case "absent": {
      return undefined;
    }

    default: {
      return undefined;
    }
  }
}

// The scopes the mutation waits on; undefined when it waits on every refetch it started.
function waitsOf(
  history: History,
  input: string | undefined,
  reported: string[],
  reach: Set<string>
): WaitName[] | undefined {
  switch (history.awaits) {
    case "none": {
      return [];
    }

    case "definition a":
    case "labels": {
      return [history.awaits];
    }

    case "function: a": {
      reach.add("awaits function");

      return [input === "x" ? "definition a" : "labels"];
    }

    case "function throws": {
      reported.push("awaits threw");
      reach.add("awaits throws");

      return undefined;
    }

    case "absent": {
      return undefined;
    }

    default: {
      return undefined;
    }
  }
}

interface Progress {
  phase: "fn" | "waiting" | "done";
}

function model(history: History): Expected {
  const reach = new Set<string>();
  const held = new Map<Key, Held>();
  const calls: { readonly key: Key; answered: boolean }[] = [];
  const reported: string[] = [];
  const steps: StepView[] = [];
  const awaiting = new Set<Key>();
  const progress: Progress = { phase: "fn" };
  let clearedSinceCall = false;
  let settledOutcome = "pending";
  const input = history.call === "input" ? "x" : undefined;
  const doneValue = `done:${String(input)}`;
  const result = resultOf(history, input, reach);

  if (input === undefined) {
    reach.add("the call object left out");
  }

  if (isBare(history)) {
    reach.add("a function as the definition");
  }

  const startFetch = (entryKey: Key, record: Held) => {
    calls.push({ key: entryKey, answered: false });
    record.fetch = calls.length - 1;
  };

  const seed = () => {
    for (const [index, entryKey] of KEYS.entries()) {
      const start = history.starts[index] ?? { data: false, fetching: false };

      if (start.data || start.fetching) {
        const record: Held = {
          data: start.data ? `${entryKey}0` : undefined,
          invalidated: false,
          fetch: undefined,
        };

        held.set(entryKey, record);

        if (start.fetching) {
          startFetch(entryKey, record);
        }
      }
    }
  };

  seed();

  const finish = () => {
    progress.phase = "done";
    settledOutcome = result;
  };

  // The updates write first; true when they throw, so the mutation falls back to the default
  // invalidate.
  const update = (written: Set<Key>): boolean => {
    const write = (entryKey: Key, value: string) => {
      const record = held.get(entryKey) ?? {
        data: undefined,
        invalidated: false,
        fetch: undefined,
      };

      record.data = value;
      record.invalidated = false;
      record.fetch = undefined;
      held.set(entryKey, record);
      written.add(entryKey);
    };

    switch (history.updates) {
      case "set a1": {
        write("a1", `u:${input}:${doneValue}`);

        return false;
      }

      case "set a1 undefined": {
        const record = held.get("a1");

        if (record?.data !== undefined || record?.fetch !== undefined) {
          reach.add("updates set undefined");
        }

        return false;
      }

      case "remove a2": {
        held.delete("a2");
        written.add("a2");
        reach.add("updates removes");

        return false;
      }

      case "updater on a": {
        for (const entryKey of ["a1", "a2"] as const) {
          const old = held.get(entryKey)?.data;

          if (old !== undefined) {
            write(entryKey, `${old}+u/${entryKey === "a1" ? 1 : 2}`);
            reach.add("an updater on a definition");
          }
        }

        return false;
      }

      case "throws after set a1": {
        write("a1", `u:${input}:${doneValue}`);
        reported.push("updates threw");
        reach.add("updates throws");

        return true;
      }

      case "absent": {
        return false;
      }

      default: {
        return false;
      }
    }
  };

  const invalidateEntry = (
    entryKey: Key,
    record: Held,
    scopes: readonly ScopeName[] | undefined,
    waits: readonly ScopeName[] | undefined,
    written: ReadonlySet<Key>
  ) => {
    const inScope =
      scopes === undefined
        ? entryKey !== "labels"
        : scopes.some((scope) => {
            return matches(scope, entryKey);
          });

    if (entryKey === "labels" && scopes === undefined && record.data !== undefined) {
      reach.add("the default invalidate skips staleTime: Infinity");
    }

    if (!inScope || written.has(entryKey)) {
      return;
    }

    if (
      entryKey !== "labels" &&
      scopes === undefined &&
      history.clientStaleTime === Infinity &&
      record.data !== undefined
    ) {
      reach.add("client staleTime: Infinity is still invalidated");
    }

    record.invalidated = record.data !== undefined || record.invalidated;

    if (record.fetch === undefined) {
      return;
    }

    startFetch(entryKey, record);

    const awaited =
      waits === undefined ||
      waits.some((scope) => {
        return matches(scope, entryKey);
      });

    if (awaited) {
      awaiting.add(entryKey);
    } else {
      reach.add("a refetch that is not awaited");
    }
  };

  const settleFn = () => {
    if (history.outcome !== "ok" || clearedSinceCall) {
      if (clearedSinceCall) {
        reach.add("clear() before fn settles");
      }

      finish();

      return;
    }

    // The scope: updates first, then the invalidate.
    const written = new Set<Key>();
    const fellBack = update(written);
    const scopes = fellBack ? undefined : scopesOf(history, input, reported, reach);
    const waits = waitsOf(history, input, reported, reach);

    for (const [entryKey, record] of held) {
      invalidateEntry(entryKey, record, scopes, waits, written);
    }

    if (awaiting.size === 0) {
      finish();
    } else {
      progress.phase = "waiting";
    }
  };

  const answer = (callIndex: number, ok: boolean) => {
    const call = calls[callIndex];

    if (call === undefined || call.answered) {
      return;
    }

    call.answered = true;
    const record = held.get(call.key);

    if (record?.fetch !== callIndex) {
      return;
    }

    record.fetch = undefined;

    if (ok) {
      record.data = `${call.key}*`;
      record.invalidated = false;
    } else if (awaiting.has(call.key)) {
      reach.add("an awaited refetch fails");
    }

    awaiting.delete(call.key);

    if (progress.phase === "waiting" && awaiting.size === 0) {
      finish();
    }
  };

  const currentCalls = (): number[] => {
    return KEYS.map((entryKey) => {
      return calls.filter((call) => {
        return call.key === entryKey;
      }).length;
    });
  };

  const currentGets = (): (string | null)[] => {
    return KEYS.map((entryKey) => {
      return held.get(entryKey)?.data ?? null;
    });
  };

  const view = (): StepView => {
    return {
      outcome: settledOutcome,
      calls: currentCalls(),
      gets: currentGets(),
      reported: [...reported],
    };
  };

  const clear = () => {
    if (progress.phase === "waiting") {
      reach.add("clear() while the mutation waits");
    }

    if (progress.phase === "fn") {
      clearedSinceCall = true;
    }

    held.clear();
    awaiting.clear();

    if (progress.phase === "waiting") {
      finish();
    }
  };

  for (const step of history.steps) {
    switch (step.kind) {
      case "fn settles": {
        if (progress.phase === "fn") {
          settleFn();
        }

        break;
      }

      case "answer": {
        const callIndex = calls.findIndex((call) => {
          return call.key === step.key && !call.answered;
        });

        answer(callIndex, step.ok);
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

    steps.push(view());
  }

  // The end: fn settles if it has not, then every fetch still asked for gets its answer.
  if (progress.phase === "fn") {
    settleFn();
  }

  steps.push(view());

  for (const [callIndex] of calls.entries()) {
    answer(callIndex, true);
  }

  return {
    steps,
    outcome: settledOutcome,
    calls: currentCalls(),
    reported: [...reported],
    gets: currentGets(),
    stale: KEYS.map((entryKey) => {
      const record = held.get(entryKey);

      return record?.data === undefined || record.invalidated;
    }),
    reach: [...reach],
  };
}

// ---------------------------------------------------------------------------------------------
// The driver

interface Call {
  readonly key: Key;
  readonly resolve: (value: string) => void;
  readonly reject: (error: Error) => void;
  answered: boolean;
}

async function flushMicrotasks(times = 30): Promise<void> {
  if (times > 0) {
    await Promise.resolve();
    await flushMicrotasks(times - 1);
  }
}

// What a toError of the history returns.
interface Converted {
  readonly from: string;
  readonly what: string;
}

interface MutationContext {
  readonly input: string | undefined;
  readonly data: string;
}

interface UpdatesContext extends MutationContext {
  readonly set: QueryClient["set"];
  readonly remove: QueryClient["remove"];
}

interface MutationSetup {
  readonly fn: (input: string | undefined) => Promise<string>;
  invalidates?: readonly QueryScope[] | ((context: MutationContext) => readonly QueryScope[]);
  awaits?: readonly QueryScope[] | ((context: MutationContext) => readonly QueryScope[]);
  updates?: (context: UpdatesContext) => void;
  toError?: (error: unknown) => Converted;
}

function defineFrom({
  toError,
  ...setup
}: MutationSetup): MutationDefinition<string | undefined, string, unknown> {
  return toError === undefined ? defineMutation(setup) : defineMutation({ ...setup, toError });
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isConverted<T>(value: T): value is T & Converted {
  return value instanceof Object && "from" in value && "what" in value;
}

function describeThrown(value: unknown): string {
  if (value instanceof Error) {
    return "Error";
  }

  if (isText(value)) {
    return "string";
  }

  return isObject(value) && Object.getPrototypeOf(value) === null
    ? "null-prototype object"
    : "object";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : describeThrown(error);
}

function describeResult<E>(result: MutationResult<string, E>, thrown: unknown): string {
  if (result.success) {
    return `ok ${result.data}`;
  }

  if (!Object.is(result.success, false)) {
    return `bad success:${String(result.success)}`;
  }

  const { error } = result;

  if (error instanceof Error) {
    const sameError = Object.is(error, thrown) ? " same" : "";
    const cause: unknown = error.cause;

    const causeText =
      cause === undefined
        ? "none"
        : `${describeThrown(cause)}${Object.is(cause, thrown) ? " same" : ""}`;

    return `error Error(${error.message})${sameError} cause ${causeText}`;
  }

  return isConverted(error) ? `error ${error.from}:${error.what}` : "error odd";
}

function thrownFor(outcome: Exclude<Outcome, "ok">) {
  switch (outcome) {
    case "Error": {
      return new Error("boom");
    }

    case "object": {
      return { code: 1 };
    }

    case "string": {
      return "oops";
    }

    case "null-prototype object": {
      return { __proto__: null };
    }

    default: {
      return { __proto__: null };
    }
  }
}

function toErrorFor(
  setup: ToErrorSetup,
  from: string
): ((error: unknown) => Converted) | undefined {
  if (setup === "absent") {
    return undefined;
  }

  return (error) => {
    if (setup === "throws") {
      throw new Error("toError threw");
    }

    return { from, what: describeThrown(error) };
  };
}

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const calls: Call[] = [];
  const reported: string[] = [];

  const fetchOf = async (entryKey: Key): Promise<string | undefined> => {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    calls.push({ key: entryKey, resolve, reject, answered: false });

    return await promise;
  };

  const queries = defineQueries("oracle-mutation", {
    a: async (id: number) => {
      return await fetchOf(id === 1 ? "a1" : "a2");
    },
    labels: {
      fn: async () => {
        return await fetchOf("labels");
      },
      staleTime: Infinity,
    },
  });

  const entries: Readonly<Record<Key, QueryEntry<string | undefined>>> = {
    a1: queries.a(1),
    a2: queries.a(2),
    labels: queries.labels(),
  };

  const scopeOf = (scope: ScopeName): QueryScope => {
    switch (scope) {
      case "definition a": {
        return queries.a;
      }

      case "entry a1": {
        return entries.a1;
      }

      case "entry a2": {
        return entries.a2;
      }

      case "labels": {
        return queries.labels;
      }

      default: {
        return queries.labels;
      }
    }
  };

  const invalidatesOf = (): MutationSetup["invalidates"] => {
    switch (history.invalidates) {
      case "function: a2": {
        return ({ input, data }) => {
          return [scopeOf(input === "x" && data === "done:x" ? "entry a2" : "entry a1")];
        };
      }

      case "function throws": {
        return () => {
          throw new Error("invalidates threw");
        };
      }

      case "none": {
        return [];
      }

      case "definition a":
      case "entry a1":
      case "labels": {
        return [scopeOf(history.invalidates)];
      }

      case "absent": {
        return undefined;
      }

      default: {
        return undefined;
      }
    }
  };

  const awaitsOf = (): MutationSetup["awaits"] => {
    switch (history.awaits) {
      case "function: a": {
        return ({ input, data }) => {
          return [scopeOf(input === "x" && data === "done:x" ? "definition a" : "labels")];
        };
      }

      case "function throws": {
        return () => {
          throw new Error("awaits threw");
        };
      }

      case "none": {
        return [];
      }

      case "definition a":
      case "labels": {
        return [scopeOf(history.awaits)];
      }

      case "absent": {
        return undefined;
      }

      default: {
        return undefined;
      }
    }
  };

  const updates: MutationSetup["updates"] = ({ input, data, set, remove }) => {
    switch (history.updates) {
      case "set a1": {
        set(entries.a1, `u:${input}:${data}`);
        break;
      }

      case "set a1 undefined": {
        set(entries.a1, undefined);
        break;
      }

      case "remove a2": {
        remove(entries.a2);
        break;
      }

      case "updater on a": {
        set(queries.a, (old, { input: entryInput }) => {
          return `${old}+u/${entryInput}`;
        });
        break;
      }

      case "throws after set a1": {
        set(entries.a1, `u:${input}:${data}`);
        throw new Error("updates threw");
      }

      case "absent": {
        break;
      }

      default: {
        break;
      }
    }
  };

  // The options the history gives the definition; a property it leaves out stays out.
  const setupOf = (fn: MutationSetup["fn"]): MutationSetup => {
    const setup: MutationSetup = { fn };
    const invalidates = invalidatesOf();
    const awaits = awaitsOf();
    const toError = toErrorFor(history.definitionToError, "definition");

    if (invalidates !== undefined) {
      setup.invalidates = invalidates;
    }

    if (awaits !== undefined) {
      setup.awaits = awaits;
    }

    if (history.updates !== "absent") {
      setup.updates = updates;
    }

    if (toError !== undefined) {
      setup.toError = toError;
    }

    return setup;
  };

  let client: QueryClient | undefined;

  let settleFn:
    | { readonly resolve: (value: string) => void; readonly reject: (error: unknown) => void }
    | undefined;

  let fnInput: string | undefined;
  let fnSettled = false;
  let outcome = "pending";
  const thrown = history.outcome === "ok" ? undefined : thrownFor(history.outcome);

  try {
    vi.stubGlobal("reportError", (thrownError: unknown) => {
      reported.push(messageOf(thrownError));
    });

    const clientToError = toErrorFor(history.clientToError, "client");
    const queryOptions = { staleTime: history.clientStaleTime };

    const options =
      clientToError === undefined
        ? { queries: queryOptions }
        : { queries: queryOptions, mutations: { toError: clientToError } };

    // SAFETY: examples/todos/api.ts registers mutationError for the whole program, which makes
    // mutations.toError required; these clients stand for an app that registers nothing.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    client = createQueryClient(options as QueryClientOptions);
    const activeClient = client;

    for (const [index, entryKey] of KEYS.entries()) {
      const start = history.starts[index];

      if (start?.data === true) {
        activeClient.set(entries[entryKey], `${entryKey}0`);
      }

      if (start?.fetching === true) {
        void activeClient.query({ ...entries[entryKey], staleTime: 0 }).catch(() => {});
      }
    }

    await flushMicrotasks();

    const send = async (received?: string) => {
      fnInput = received;
      const { promise, resolve, reject } = Promise.withResolvers<string>();
      settleFn = { resolve, reject };

      return await promise;
    };

    const mutation: MutationDefinition<string | undefined, string, unknown> = isBare(history)
      ? defineMutation(send)
      : defineFrom(setupOf(send));

    const run = async () => {
      try {
        const result =
          history.call === "input"
            ? await activeClient.mutate(mutation, { input: "x" })
            : await activeClient.mutate(mutation);

        outcome = describeResult(result, thrown);
      } catch (error) {
        outcome = `rejected ${messageOf(error)}${Object.is(error, thrown) ? " same" : ""}`;
      }
    };

    void run();

    await flushMicrotasks();

    const settle = () => {
      if (fnSettled) {
        return;
      }

      fnSettled = true;

      if (history.outcome === "ok") {
        settleFn?.resolve(`done:${String(fnInput)}`);
      } else {
        settleFn?.reject(thrown);
      }
    };

    const answer = (step: Extract<Step, { kind: "answer" }>) => {
      const call = calls.find((candidate) => {
        return candidate.key === step.key && !candidate.answered;
      });

      if (call === undefined) {
        return;
      }

      call.answered = true;

      if (step.ok) {
        call.resolve(`${step.key}*`);
      } else {
        call.reject(new Error(`${step.key} failed`));
      }
    };

    const currentCalls = () => {
      return KEYS.map((entryKey) => {
        return calls.filter((call) => {
          return call.key === entryKey;
        }).length;
      });
    };

    const currentGets = () => {
      return KEYS.map((entryKey) => {
        return activeClient.get(entries[entryKey]) ?? null;
      });
    };

    const observeStep = () => {
      observe("step", {
        outcome,
        calls: currentCalls(),
        gets: currentGets(),
        reported: [...reported],
      });
    };

    await inOrder(history.steps.values(), async (step) => {
      switch (step.kind) {
        case "fn settles": {
          settle();
          break;
        }

        case "answer": {
          answer(step);
          break;
        }

        case "clear": {
          activeClient.clear();
          break;
        }

        default: {
          break;
        }
      }

      await flushMicrotasks();
      observeStep();
    });

    settle();
    await flushMicrotasks();
    observeStep();

    // Every fetch still asked for gets its answer, in the order it was asked for; an answer can
    // start no fetch, so one pass answers them all.
    for (const call of calls) {
      if (!call.answered) {
        call.answered = true;
        call.resolve(`${call.key}*`);
      }
    }

    await flushMicrotasks();

    const endCalls = currentCalls();
    const endGets = currentGets();
    const endReported = [...reported];
    const stale: boolean[] = [];

    await inOrder(KEYS.values(), async (entryKey) => {
      const before = calls.length;
      void activeClient.query({ ...entries[entryKey], staleTime: Infinity }).catch(() => {});
      await flushMicrotasks();
      stale.push(calls.length > before);
    });

    observe("end", { outcome, calls: endCalls, gets: endGets, reported: endReported, stale });
  } catch (error) {
    observe("crash", String(error));
  } finally {
    client?.clear();
    vi.unstubAllGlobals();
  }
}

// ---------------------------------------------------------------------------------------------
// The checks

interface EndView {
  readonly outcome: string;
  readonly calls: readonly number[];
  readonly gets: readonly (string | null)[];
  readonly reported: readonly string[];
  readonly stale: readonly boolean[];
}

type Check = (
  history: History,
  observations: readonly Observation[],
  expected: Expected
) => Verdict;

function isStepView(value: unknown): value is StepView {
  return isObject(value);
}

function isEndView(value: unknown): value is EndView {
  return isObject(value);
}

function observed(observations: readonly Observation[], checkpoint: string) {
  return observations.flatMap((observation) => {
    return observation.checkpoint === checkpoint ? [observation.value] : [];
  });
}

function crashed(observations: readonly Observation[], law: string): Verdict | undefined {
  const [crash] = observed(observations, "crash");

  return crash === undefined
    ? undefined
    : differs("crash", law, crash, undefined, "production threw");
}

function checkEnd(law: string, field: keyof EndView, what: string): Check {
  return (_, observations, expected) => {
    const [end] = observed(observations, "end");

    return (
      crashed(observations, law) ??
      differs("end", law, isEndView(end) ? end[field] : undefined, expected[field], what) ??
      pass
    );
  };
}

function checkSteps(law: string, field: keyof StepView, what: string): Check {
  return (_, observations, expected) => {
    const crash = crashed(observations, law);

    if (crash !== undefined) {
      return crash;
    }

    const steps = observed(observations, "step");

    for (const [index, owed] of expected.steps.entries()) {
      const step = steps[index];
      const actual = isStepView(step) ? step[field] : undefined;
      // The wait owns when the mutation settles; the result owns what it settles with.
      const settledActual = field === "outcome" ? actual !== "pending" : actual;
      const settledOwed = field === "outcome" ? owed.outcome !== "pending" : owed[field];

      const verdict = differs(
        "step",
        law,
        settledActual,
        settledOwed,
        `${what} after step ${index}`
      );

      if (verdict !== undefined) {
        return verdict;
      }
    }

    return pass;
  };
}

function allOf(...checks: readonly Check[]): Check {
  return (history, observations, expected) => {
    for (const check of checks) {
      const verdict = check(history, observations, expected);

      if (verdict !== pass) {
        return verdict;
      }
    }

    return pass;
  };
}

// ---------------------------------------------------------------------------------------------
// Reach

const STATES = [
  "the default invalidate skips staleTime: Infinity",
  "client staleTime: Infinity is still invalidated",
  "updates set undefined",
  "updates removes",
  "an updater on a definition",
  "updates throws",
  "invalidates throws",
  "awaits function",
  "awaits throws",
  "a refetch that is not awaited",
  "an awaited refetch fails",
  "clear() before fn settles",
  "clear() while the mutation waits",
  "definition toError",
  "client toError",
  "toError throws",
  "the default conversion",
  "a function as the definition",
  "the call object left out",
] as const;

const bothKinds: readonly Start[] = [
  { data: true, fetching: true },
  { data: true, fetching: false },
  { data: true, fetching: true },
];

function plain(history: History, changes: Partial<History>): History {
  return {
    ...history,
    starts: bothKinds,
    clientStaleTime: 60_000,
    invalidates: "absent",
    awaits: "absent",
    updates: "absent",
    outcome: "ok",
    definitionToError: "absent",
    clientToError: "absent",
    form: "options",
    call: "input",
    steps: [{ kind: "fn settles" }],
    ...changes,
  };
}

const answer = (entryKey: Key, ok = true): Step => {
  return { kind: "answer", key: entryKey, ok };
};

const constructed = [
  {
    name: "the default invalidate with labels fetching",
    enters: ["the default invalidate skips staleTime: Infinity"],
    build: (history: History): History => {
      return plain(history, {});
    },
  },
  {
    name: "the default invalidate with client staleTime: Infinity",
    enters: ["client staleTime: Infinity is still invalidated"],
    build: (history: History): History => {
      return plain(history, { clientStaleTime: Infinity });
    },
  },
  {
    name: "updates sets a(1) to undefined",
    enters: ["updates set undefined"],
    build: (history: History): History => {
      return plain(history, { updates: "set a1 undefined" });
    },
  },
  {
    name: "updates removes a(2) and an updater writes a",
    enters: ["updates removes"],
    build: (history: History): History => {
      return plain(history, { updates: "remove a2" });
    },
  },
  {
    name: "an updater on the definition a",
    enters: ["an updater on a definition"],
    build: (history: History): History => {
      return plain(history, { updates: "updater on a", invalidates: "labels" });
    },
  },
  {
    name: "updates throws after writing a(1)",
    enters: ["updates throws"],
    build: (history: History): History => {
      return plain(history, { updates: "throws after set a1", invalidates: "labels" });
    },
  },
  {
    name: "awaits as a function reading input and data",
    enters: ["awaits function"],
    build: (history: History): History => {
      return plain(history, { awaits: "function: a" });
    },
  },
  {
    name: "invalidates and awaits throw",
    enters: ["invalidates throws", "awaits throws"],
    build: (history: History): History => {
      return plain(history, { invalidates: "function throws", awaits: "function throws" });
    },
  },
  {
    name: "awaits none while a(1) refetches",
    enters: ["a refetch that is not awaited"],
    build: (history: History): History => {
      return plain(history, { awaits: "none", steps: [{ kind: "fn settles" }, answer("a1")] });
    },
  },
  {
    name: "the awaited refetch of a(1) fails",
    enters: ["an awaited refetch fails"],
    build: (history: History): History => {
      return plain(history, {
        invalidates: "entry a1",
        steps: [{ kind: "fn settles" }, answer("a1"), answer("a1", false)],
      });
    },
  },
  {
    name: "clear() before fn settles",
    enters: ["clear() before fn settles"],
    build: (history: History): History => {
      return plain(history, {
        updates: "set a1",
        steps: [{ kind: "clear" }, { kind: "fn settles" }],
      });
    },
  },
  {
    name: "clear() while the mutation waits",
    enters: ["clear() while the mutation waits"],
    build: (history: History): History => {
      return plain(history, { steps: [{ kind: "fn settles" }, { kind: "clear" }] });
    },
  },
  {
    name: "a failure with both toErrors",
    enters: ["definition toError"],
    build: (history: History): History => {
      return plain(history, {
        outcome: "object",
        definitionToError: "returns",
        clientToError: "throws",
      });
    },
  },
  {
    name: "a failure with the client's toError",
    enters: ["client toError"],
    build: (history: History): History => {
      return plain(history, { outcome: "string", clientToError: "returns" });
    },
  },
  {
    name: "a failure whose toError throws",
    enters: ["toError throws"],
    build: (history: History): History => {
      return plain(history, {
        outcome: "Error",
        definitionToError: "throws",
        clientToError: "returns",
      });
    },
  },
  {
    name: "a call with no call object, whose updates and invalidates read input",
    enters: ["the call object left out"],
    build: (history: History): History => {
      return plain(history, { call: "omitted", updates: "set a1", invalidates: "function: a2" });
    },
  },
  {
    name: "a mutation given as its fn alone",
    enters: ["a function as the definition"],
    build: (history: History): History => {
      return plain(history, { form: "function" });
    },
  },
  {
    name: "a null-prototype object thrown with no toError",
    enters: ["the default conversion"],
    build: (history: History): History => {
      return plain(history, { outcome: "null-prototype object" });
    },
  },
] as const;

function historiesFor() {
  return { arbitrary: histories, states: STATES, runs: 100, fixedSeeds: [20_261_210], constructed };
}

function corrupt(
  trace: readonly Observation[],
  checkpoint: string,
  index: number,
  field: string,
  value: unknown
): readonly Observation[] {
  let seen = -1;

  return trace.map((observation) => {
    if (observation.checkpoint !== checkpoint) {
      return observation;
    }

    seen += 1;
    const original = observation.value;

    return seen === index && isObject(original)
      ? { ...observation, value: { ...original, [field]: value } }
      : observation;
  });
}

// ---------------------------------------------------------------------------------------------
// The properties

oracleProperty({
  id: "mutation/result",
  law: {
    statement:
      "For every outcome of fn, client.mutate resolves with { success: true, data }, or with { success: false, error } where error comes from the definition's toError, else the client's, else the default conversion (an Error as it is, another object as the cause of an Error with no message, a primitive as the message of an Error that keeps it as the cause), and rejects with fn's own error when the chosen toError throws.",
    authority:
      'SPEC.md, "ミューテーションのエラー": "定義に書いたミューテーションでは、mutations.toError の代わりに、定義の toError を使う", "toError が throw すると、ライブラリはエスカレートとして扱い、元のエラーのまま" and the default conversion "error instanceof Error ? error : new Error(Object(error) === error ? undefined : String(error), { cause: error })"; INVARIANTS.md M1.',
    limits:
      "fn's error is an Error, a plain object, a string, or a null-prototype object; toError returns a plain object or throws.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkEnd(RESULT, "outcome", "the mutation's result"),
  calibrations: [
    {
      name: "the client's toError wins over the definition's",
      law: RESULT,
      history: { constructed: "a failure with both toErrors" },
      corrupt: (trace) => {
        return corrupt(trace, "end", 0, "outcome", "error client:object");
      },
    },
  ],
  owns: [
    "src/core/define-mutation.ts#defineMutation",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "mutation/writes",
  law: {
    statement:
      "For every success with no clear() since the call, updates' set writes its value and remove drops the entry; a failure, or a clear() before fn settles, writes nothing.",
    authority:
      'SPEC.md, "ミューテーション": "updates でキャッシュのデータを書き換え、エントリを消す" and "呼び出した後に client.clear() した場合、ミューテーションはその時点から先、キャッシュに何もしない".',
    limits: "No component shows an entry, so remove drops it at once.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: allOf(
    checkSteps(WRITES, "gets", "the data each entry holds"),
    checkEnd(WRITES, "gets", "the data each entry ends with")
  ),
  calibrations: [
    {
      name: "updates' write is lost",
      law: WRITES,
      history: { constructed: "an updater on the definition a" },
      corrupt: (trace) => {
        return corrupt(trace, "end", 0, "gets", ["a10", "a20", "labels0"]);
      },
    },
  ],
  owns: [
    "src/core/define-mutation.ts#defineMutation",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "mutation/scope",
  law: {
    statement:
      "For every success with no clear() since the call, the entries invalidated are those in invalidates, or every entry but those of a definition with staleTime: Infinity when invalidates is absent or it or updates throws, minus those updates wrote or removed; an invalidated entry with a running fetch refetches, and no other fetch starts.",
    authority:
      'SPEC.md, "ミューテーション": "成功した後は既定ですべてのエントリを invalidate する", "定義に staleTime: Infinity を書いたクエリのエントリは、既定の invalidate (すべて) から外れる", "書いたエントリと消したエントリは invalidate から外れる" and "表示中か取得中のエントリは再取得を始める"; "アプリが渡した関数の例外": "updates、関数で書いた invalidates | ミューテーションは成功のまま、既定の invalidate (すべて) に戻す".',
    limits: "Only entries with a running fetch refetch, as no component shows an entry.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: allOf(
    checkSteps(SCOPE, "calls", "fetches started"),
    checkEnd(SCOPE, "calls", "fetches started by the end"),
    checkEnd(SCOPE, "stale", "the entries left stale")
  ),
  calibrations: [
    {
      name: "the default invalidate refetches labels",
      law: SCOPE,
      history: { constructed: "the default invalidate with labels fetching" },
      corrupt: (trace) => {
        return corrupt(trace, "step", 0, "calls", [2, 1, 2]);
      },
    },
  ],
  owns: [
    "src/core/define-mutation.ts#defineMutation",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "mutation/wait",
  law: {
    statement:
      "For every call, the mutation settles once fn has settled and the refetches it started that awaits covers, all of them when awaits is absent or throws, have ended, by succeeding, failing, or being ended by clear().",
    authority:
      'SPEC.md, "ミューテーション": "待つのは awaits の範囲と optimistic の set が指すエントリの再取得で、awaits を書かなければすべてを待つ", "再取得に失敗しても、ミューテーションは成功のまま" and "ミューテーションが再取得を待っている間に clear() した場合は、clear() がその再取得を中断する。ミューテーションはそのまま終わる"; "アプリが渡した関数の例外": "関数で書いた awaits | ミューテーションは成功のまま、始めた再取得をすべて待つ".',
    limits: "One mutation at a time.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkSteps(WAIT, "outcome", "whether the mutation has settled"),
  calibrations: [
    {
      name: "the mutation settles before its awaited refetch",
      law: WAIT,
      history: { constructed: "the awaited refetch of a(1) fails" },
      corrupt: (trace) => {
        return corrupt(trace, "step", 0, "outcome", "ok done:x");
      },
    },
  ],
  owns: [
    "src/core/define-mutation.ts#defineMutation",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "mutation/reports",
  law: {
    statement:
      "For every updates, invalidates, or awaits function that throws, its error is reported once; when updates throws, writes made before it threw stay and are excluded while invalidations fall back to the default invalidate (skipping invalidates); when invalidates throws, invalidations fall back to the default invalidate; when awaits throws, every started refetch is awaited.",
    authority:
      'SPEC.md, "アプリが渡した関数の例外": "既定の動きに戻し、エラーは reportError で報告する" and its table for updates, invalidates, and awaits.',
    limits:
      "reportError is the runtime's; the Node fallback is in tests/core/report-global-error.test.ts.",
  },
  histories: historiesFor(),
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: allOf(
    checkSteps(REPORTS, "reported", "what was reported"),
    checkEnd(REPORTS, "reported", "what was reported by the end")
  ),
  calibrations: [
    {
      name: "a throwing awaits goes unreported",
      law: REPORTS,
      history: { constructed: "invalidates and awaits throw" },
      corrupt: (trace) => {
        return corrupt(trace, "step", 0, "reported", ["invalidates threw"]);
      },
    },
  ],
  owns: [
    "src/core/define-mutation.ts#defineMutation",
    "src/core/query-client.ts#createQueryClient",
  ],
});
