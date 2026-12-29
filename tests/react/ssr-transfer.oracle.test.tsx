// @vitest-environment happy-dom

/*
This oracle owns the handoff of server data in streaming SSR: where `injectQueryData` puts its
scripts in the HTML and what each carries, what the browser's cache holds once the scripts have run
and `receiveQueryData` has been called, how long data nobody reads stays, and whether a component
that mounts then fetches again. It owns `src/core/transfer.ts#injectQueryData`,
`#receiveQueryData`, and `src/core/hydration.ts#hydrate` and `#dehydrate`, with the client's part
that takes received data into the cache (`src/core/query-client.ts#createQueryClient`).

```ts
await server.query(todoQueries.detail(1)); // the API answered {"tags":{"__proto__":{"n":3}}}
html.pipeThrough(injectQueryData(server, { nonce })); // → the same HTML bytes, plus <script nonce>s
receiveQueryData(browser); browser.get(todoQueries.detail(1)); // → {"tags":{"__proto__":{"n":3}}}, own key
// the browser already holds the entry from time b → replaced by data fetched at b or later
// a component that mounts within staleTime of the data's time → does not fetch
browser.invalidate(todoQueries.detail(2)); // → every entry received and not read yet is invalidated
```

Why can a value that `JSON.parse` built on the server come out different in the browser? A script
is a JavaScript expression, not a JSON text: in an object literal, `"__proto__": x` sets the
prototype instead of making a property. And `JSON.stringify(-0)` is `"0"`.

Three parts make up the handoff. The flushes: the shell is the chunks up to the first macrotask
without one, and its data goes before `</head>`, or at the start of a page that is not a document;
React can write several flushes in one macrotask after it, so every later chunk carries, at its
first point where a script may go, the data the server cache got since the last script. The arrival:
the browser's cache takes received data unless it holds data for the entry from a later time, and
updates any mounted component showing that entry once no React Action is running; a fetch that runs
in the browser, except one of a next page, goes on, and its result replaces the received data. The
holding: unread received data counts as written when it arrived and stays the client's `gcTime` from
then, while an entry already in the cache uses its definition's `gcTime` (reset from arrival when
replaced); received data is fresh for `staleTime` from the time it was fetched, like data that `set`
wrote. Until someone reads it, the client knows it only by its key, without its definition's
`staleTime` or its `input`, so an invalidate or a `set` over a definition invalidates it whatever
the scope.

The laws:

- Round trip. For every JSON text the server's `fn` parsed whose data reaches the browser's cache,
  the browser's cache holds a value equal to `JSON.parse` of that text with every `-0` as `0`: the
  same own keys (`__proto__` included), plain prototypes, and numbers.
- Arrival and holding. For every entry, received data replaces what the browser holds unless that is
  from a later time, and updates any mounted component showing that entry once no Action runs; data
  nobody reads is gone the client's `gcTime` after it arrived, while an entry already in the cache
  uses its definition's `gcTime`; a `remove` of the entry, or `clear()`, drops it, read or not,
  until data for it arrives again; every invalidate, and every `set` over a definition, invalidates
  all data nobody has read yet, whatever its scope, until received data replaces it; and a component that
  mounts fetches exactly when the data it finds is `staleTime` old or more or invalidated, or there
  is none, whatever happened to the entry before.
- Flushes. For every response, the data goes before the HTML that shows it: the shell's script sits
  before `</head>` for a document and at the start of a page that is not a document, every later
  chunk's script sits at the chunk's first point where a script may go, and each script carries the
  data each entry holds when it is written, unless that same data was sent before; nothing is sent
  twice.
- Failures. For every entry whose latest server fetch failed, or that the server invalidated or
  removed after its latest successful fetch, no script carries its data until a later fetch
  succeeds.
- The HTML. For every response, the output without the injected scripts is the input byte for byte
  and parses via `parse5` to the same DOM tree and parser mode; each script carries the nonce; no
  output chunk is empty; the stream ends without an error, also when the reader cancels it, leaving
  no timer; and when `serialize` throws, the response fails with that error and ends before the
  chunk that would have held the script.

How the oracle knows: the model replays the server's fetches against the chunks and macrotasks to
predict each script's place and `{ key, at }` items, then replays the browser's clock (prior
writes, an optional mounted component with or without a running Action and refetch, arrivals, one
write, the read, the mount) to predict each entry's value, the watched component's committed view,
and the fetches a mount makes, from `JSON.parse` of each text alone. The driver runs the real
`injectQueryData` on a fake clock, parses the output with `parse5` (WHATWG's parser), executes the
parsed `#text` of each runnable injected `<script>` in document order spaced in time, reads each
script's parsed `nonce` attribute, and calls `receiveQueryData` before, between, or after them.
Among the scripts the browser makes one write: an invalidate of every entry or of one, a `set` with
an updater over the definition or one entry, a `remove` of one entry, or `clear()`. It records
errors, the output stream and parsed DOM tree/mode, each script's place and nonce and `{ key, at }`
batches, a record of each entry's value (own keys and prototypes, by brand checks), the watched
component's views, and the fetches a mount makes.

Limits: one clock for the server and the browser (the data's time is the server's clock, as in
TanStack Query); the HTML is a small document or fragment without raw text, `template`, `svg`, or
`math` (`tests/core/html-position.oracle.test.ts` checks those places against parse5); only default
and throwing `serialize` (custom non-throwing `serialize` is not exercised); only finite `gcTime`
(`gcTime: Infinity` is not exercised); among the scripts, `set` with a direct value is not
exercised; reads use `get(entry)` rather than `get(definition)`; `watch` is only enabled on an entry
with a browser prior and no conflicting write (except `remove entry` during a running Action, which
starts a refetch while pinned); a refetch that runs as data arrives always succeeds, after the last
script; and `freezeInDevelopment` / `replaceEqualDeep` reference preservation are not asserted here.
*/

import { runInThisContext } from "node:vm";

import { differs, oracleProperty, pass, violation, withinTurns } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";
import { act, Suspense, useLayoutEffect, useTransition } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import * as v from "valibot";
import { vi } from "vite-plus/test";

import { INBOX } from "../../src/core/transfer.ts";
import {
  defineQueries,
  injectQueryData,
  QueryProvider,
  receiveQueryData,
  useIsFetching,
  useQuery,
} from "../../src/index.ts";
import type { QueryClient } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { parseHtml } from "../support/html-oracle.ts";
import type { InjectedScript } from "../support/html-oracle.ts";
import { inOrder } from "../support/in-order.ts";
import { isolateReact } from "../support/isolate-react.ts";

// Histories. A history is data, so that every constructed history goes back through the arbitrary:
// a JSON tree for each server response. `planOf` turns it into the plan the driver runs.

type JsonTree =
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "array"; readonly items: readonly JsonTree[] }
  | {
      readonly kind: "object";
      readonly members: readonly { readonly key: string; readonly value: JsonTree }[];
    };

interface ServerEvent {
  readonly id: number;
  // The chunk this event comes before; past the last chunk means before the response ends.
  readonly before: number;
  readonly kind: "fetch" | "fail" | "invalidate" | "remove";
  readonly response: JsonTree;
  // Milliseconds since the server's previous event: 0 is two events in one millisecond, and -5000
  // is a server clock that goes back.
  readonly gap: number;
}

interface BrowserPrior {
  // What the browser did with the entry before any script ran: nothing, `set` data, or a fetch
  // that failed and then an `invalidate`.
  readonly kind: "none" | "data" | "failed";
  readonly at: number;
}

interface BrowserWrite {
  // The browser's one write among the scripts: it comes before the script at `before`, after
  // receiveQueryData when that comes at the same script; past the last script means after them all.
  readonly kind:
    | "none"
    | "invalidate all"
    | "invalidate entry"
    | "set definition"
    | "set entry"
    | "remove entry"
    | "clear";
  readonly id: number;
  readonly before: number;
}

interface History {
  readonly document: boolean;
  readonly shellSplit: number;
  // Up to two places where each flush is cut into chunks.
  readonly flushSplits: readonly (readonly number[])[];
  readonly flushes: number;
  // Whether a macrotask passes after each chunk; the one after the last chunk comes before the end.
  readonly macrotaskAfter: readonly boolean[];
  readonly ending: "close" | "cancel";
  readonly nonce: string;
  readonly serialize: "default" | "throws";
  readonly events: readonly ServerEvent[];
  readonly priors: readonly BrowserPrior[];
  readonly receiveBefore: number;
  readonly write: BrowserWrite;
  readonly scriptGap: number;
  readonly readAfter: number;
  readonly mountAfter: number;
  readonly definitionGcTime: "absent" | 7000;
  readonly watch: "none" | 0 | 1 | 2;
  readonly watchDuringAction: boolean;
  readonly watchRefetch: boolean;
}

const IDS = [0, 1, 2] as const;

const LITERALS = [
  "null",
  "true",
  "false",
  "0",
  "-0",
  "1",
  "-1.5",
  "1e21",
  '"a"',
  '"</script><script>x</script>"',
  '"<!--<script>"',
  '"\u2028\u2029"',
  String.raw`"\ud800"`,
  String.raw`"\"__proto__\":1"`,
] as const;

const KEYS = ["a", "b", "0", "", "__proto__", "constructor", "toString"] as const;

const NONCES = ["none", "r4nd0m", 'a"&b', 'a"&amp;b'] as const;

const jsonTree: fc.Arbitrary<JsonTree> = fc.letrec<{ tree: JsonTree }>((tie) => {
  return {
    tree: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      fc.record({ kind: fc.constant("literal" as const), text: fc.constantFrom(...LITERALS) }),
      fc.record({
        kind: fc.constant("array" as const),
        items: fc.array(tie("tree"), { maxLength: 3 }),
      }),
      fc.record({
        kind: fc.constant("object" as const),
        members: fc.array(fc.record({ key: fc.constantFrom(...KEYS), value: tie("tree") }), {
          maxLength: 3,
        }),
      })
    ),
  };
}).tree;

const MAX_CHUNKS = 8;

const historyFields = {
  document: fc.boolean(),
  shellSplit: fc.constantFrom(0, 9, 30),
  flushSplits: fc.array(
    fc.array(fc.constantFrom(0, 3, 6, 13, 20), { minLength: 2, maxLength: 2 }),
    { minLength: 3, maxLength: 3 }
  ),
  flushes: fc.integer({ min: 1, max: 3 }),
  macrotaskAfter: fc.array(fc.boolean(), { minLength: MAX_CHUNKS, maxLength: MAX_CHUNKS }),
  ending: fc.constantFrom("close" as const, "cancel" as const),
  nonce: fc.constantFrom(...NONCES),
  serialize: fc.constantFrom("default" as const, "default" as const, "throws" as const),
  events: fc.array(
    fc.record({
      id: fc.constantFrom(...IDS),
      before: fc.integer({ min: 0, max: 8 }),
      kind: fc.constantFrom(
        "fetch" as const,
        "fetch" as const,
        "fetch" as const,
        "fail" as const,
        "invalidate" as const,
        "remove" as const
      ),
      response: jsonTree,
      gap: fc.oneof(fc.integer({ min: 0, max: 2000 }), fc.constantFrom(0, -5000)),
    }),
    { maxLength: 6 }
  ),
  priors: fc.array(
    fc.record({
      kind: fc.constantFrom("none" as const, "data" as const, "failed" as const),
      at: fc.integer({ min: 0, max: 6000 }),
    }),
    { minLength: IDS.length, maxLength: IDS.length }
  ),
  receiveBefore: fc.integer({ min: 0, max: 4 }),
  write: fc.record({
    kind: fc.constantFrom(
      "none" as const,
      "none" as const,
      "invalidate all" as const,
      "invalidate entry" as const,
      "set definition" as const,
      "set entry" as const,
      "remove entry" as const,
      "clear" as const
    ),
    id: fc.constantFrom(...IDS),
    // Mostly after the scripts, where received data waits for a read.
    before: fc.oneof(fc.integer({ min: 0, max: 4 }), fc.constant(4)),
  }),
  scriptGap: fc.constantFrom(0, 45_000),
  readAfter: fc.constantFrom(0, 6999, 7000, 89_999, 90_000),
  mountAfter: fc.constantFrom(1000, 54_999, 55_000, 59_999, 60_000, 120_000),
  definitionGcTime: fc.constantFrom("absent" as const, 7000 as const),
  watch: fc.constantFrom("none" as const, "none" as const, ...IDS),
  watchDuringAction: fc.boolean(),
  watchRefetch: fc.boolean(),
};

const refetchFields = {
  ...historyFields,
  serialize: fc.constant("default" as const),
  events: fc.array(
    fc.record({
      id: fc.constantFrom(...IDS),
      before: fc.integer({ min: 0, max: 3 }),
      kind: fc.constant("fetch" as const),
      response: jsonTree,
      gap: fc.integer({ min: 0, max: 2000 }),
    }),
    { minLength: 1, maxLength: 6 }
  ),
  priors: fc.array(
    fc.record({ kind: fc.constant("data" as const), at: fc.integer({ min: 0, max: 2000 }) }),
    { minLength: IDS.length, maxLength: IDS.length }
  ),
  write: fc.constant({ kind: "none" as const, id: 0, before: 0 }),
  watch: fc.constantFrom(...IDS),
  watchRefetch: fc.constant(true),
};

const histories: fc.Arbitrary<History> = fc.oneof(
  { weight: 4, arbitrary: fc.record(historyFields) },
  { weight: 1, arbitrary: fc.record(refetchFields) }
);

const T0 = 1_700_000_000_000;
const BROWSER_START = T0 + 7000;
const STALE_TIME = 60_000;
const GC_TIME = 90_000;
const SHORT_GC_TIME = 7000;

const DOCUMENT_SHELL = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><main>';
const DOCUMENT_END = "</main></body></html>";
const FRAGMENT_SHELL = '<div id="root"><h1>t</h1>';
const FRAGMENT_END = "</div>";

interface PlannedEvent {
  readonly id: number;
  readonly before: number;
  readonly kind: "fetch" | "fail" | "invalidate" | "remove";
  readonly text: string;
  readonly at: number;
}

interface Plan {
  readonly document: boolean;
  readonly chunks: readonly string[];
  readonly macrotaskAfter: readonly boolean[];
  readonly ending: "close" | "cancel";
  readonly nonce: string | undefined;
  readonly serialize: "default" | "throws";
  readonly events: readonly PlannedEvent[];
  readonly priors: readonly BrowserPrior[];
  readonly receiveBefore: number;
  readonly write: BrowserWrite;
  readonly scriptGap: number;
  readonly readAfter: number;
  readonly mountAfter: number;
  readonly queryGcTime: number;
  readonly watch: number | undefined;
  readonly watchDuringAction: boolean;
  readonly watchRefetch: boolean;
}

function jsonText(tree: JsonTree): string {
  switch (tree.kind) {
    case "literal": {
      return tree.text;
    }

    case "array": {
      return `[${tree.items.map(jsonText).join(",")}]`;
    }

    case "object": {
      return `{${tree.members
        .map(({ key, value }) => {
          return `${JSON.stringify(key)}:${jsonText(value)}`;
        })
        .join(",")}}`;
    }

    default: {
      return "null";
    }
  }
}

function cut(text: string, at: readonly number[]): string[] {
  const points = [
    ...new Set(
      at.filter((point) => {
        return point > 0 && point < text.length;
      })
    ),
  ].toSorted((a, b) => {
    return a - b;
  });

  return [0, ...points].map((start, index) => {
    return text.slice(start, points[index] ?? text.length);
  });
}

function chunksOf(history: History): string[] {
  const shell = history.document ? DOCUMENT_SHELL : FRAGMENT_SHELL;
  const end = history.document ? DOCUMENT_END : FRAGMENT_END;

  const flushes = Array.from({ length: history.flushes }, (_, index) => {
    const pieces = cut(
      `<p class="${index + 1}">flush ${index + 1}</p>`,
      history.flushSplits[index] ?? []
    );

    return index + 1 === history.flushes
      ? [...pieces.slice(0, -1), `${pieces.at(-1) ?? ""}${end}`]
      : pieces;
  });

  return [...cut(shell, [history.shellSplit]), ...flushes.flat()];
}

// Records: how the oracle records a value. Own enumerable keys in sorted order, prototypes by
// identity, dates by time. `differs` ignores prototypes, so the record names them.

type Recorded =
  | null
  | boolean
  | number
  | string
  | { readonly array: readonly Recorded[] }
  | {
      readonly object: readonly (readonly [string, Recorded])[];
      readonly prototype: "Object" | "null" | "other";
    }
  | { readonly date: number }
  | { readonly absent: true }
  | { readonly other: string };

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

function isPlain(value: unknown): value is boolean | string {
  return typeof value === "boolean" || typeof value === "string";
}

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function prototypeName(prototype: unknown): "Object" | "null" | "other" {
  if (prototype === null) {
    return "null";
  }

  return prototype === Object.prototype ? "Object" : "other";
}

function recordOf(value: unknown, negativeZero: "keep" | "as zero"): Recorded {
  if (value === undefined) {
    return { absent: true };
  }

  if (value === null || isPlain(value)) {
    return value;
  }

  if (isNumber(value)) {
    return negativeZero === "as zero" && Object.is(value, -0) ? 0 : value;
  }

  const brand = Object.prototype.toString.call(value);

  if (!isObject(value)) {
    return { other: brand };
  }

  if (brand === "[object Date]" && value instanceof Date) {
    return { date: value.getTime() };
  }

  if (isList(value) && Object.getPrototypeOf(value) === Array.prototype) {
    return {
      array: Array.from(value, (item) => {
        return recordOf(item, negativeZero);
      }),
    };
  }

  if (brand === "[object Object]") {
    const fields = new Map<string, unknown>(Object.entries(value));

    return {
      object: [...fields.keys()].toSorted().map((key) => {
        return [key, recordOf(fields.get(key), negativeZero)] as const;
      }),
      prototype: prototypeName(Object.getPrototypeOf(value)),
    };
  }

  return { other: brand };
}

interface PushedItem {
  readonly key: string;
  readonly at: number;
}

interface BlockedAfter {
  readonly key: string;
  readonly at: number;
  readonly afterScript: number;
}

interface BlockedExpectation {
  readonly never: readonly PushedItem[];
  readonly after: readonly BlockedAfter[];
}

function keyOf(id: number): string {
  return JSON.stringify(["oracle-ssr", "detail", id]);
}

function comparePushed(a: PushedItem, b: PushedItem): number {
  if (a.key === b.key) {
    return a.at - b.at;
  }

  return a.key < b.key ? -1 : 1;
}

function wrapHtml(html: string, isDocument: boolean): string {
  return isDocument ? html : `<!DOCTYPE html><html><head></head><body>${html}</body></html>`;
}

interface Script {
  readonly offset: number;
  // Where the chunk that holds the script starts: the output ends there if serialize throws.
  readonly cutoff: number;
  readonly phase: "shell timer" | "shell flush" | "later chunk";
  readonly pushed: readonly PushedItem[];
  readonly items: readonly PlannedEvent[];
}

const SERIALIZE_ERROR = "cannot serialize";

interface WatchedView {
  readonly data: Recorded;
  readonly isFetching: boolean;
}

interface Expected {
  readonly stream: {
    readonly ended: string;
    readonly text: string;
    readonly mode: string;
    readonly tree: string;
    readonly offsets: readonly number[];
    readonly nonces: readonly (string | null)[];
    readonly emptyChunks: 0;
    readonly timers: 0;
  };
  readonly pushes: readonly (readonly PushedItem[])[];
  // Entries that scripts must not carry: failed or invalidated on the server.
  readonly blocked: BlockedExpectation;
  readonly sources: readonly ("browser" | "server" | "none")[];
  readonly cache: readonly Recorded[];
  readonly watchedDuringRefetch: WatchedView | undefined;
  readonly watched: WatchedView | undefined;
  readonly watchedDuringAction: WatchedView | undefined;
  readonly fetches: readonly number[];
  readonly reach: readonly string[];
}

// Where a script may go: right after a `>` that closes a tag, outside a document's prologue
// (`<!DOCTYPE html>` and `<html>`), and at the start of a page that is not a document.
function safePoints(text: string, document: boolean): number[] {
  const closes = [...text.matchAll(/>/gu)].map((match) => {
    return match.index + 1;
  });

  return document ? closes.slice(2) : [0, ...closes];
}

interface ServerEntry {
  latest: PlannedEvent | undefined;
  blocked: boolean;
}

function serverAfter(plan: Plan, lastBefore: number): Map<number, ServerEntry> {
  const entries = new Map<number, ServerEntry>();

  for (const event of plan.events) {
    if (event.before <= lastBefore) {
      const entry = entries.get(event.id) ?? { latest: undefined, blocked: false };

      if (event.kind === "fetch") {
        entry.latest = event;
        entry.blocked = false;
      } else if (entry.latest !== undefined) {
        entry.blocked = true;
      }

      entries.set(event.id, entry);
    }
  }

  return entries;
}

function shellSizeOf(plan: Plan, reach: Set<string>): number {
  const shellEnd = plan.macrotaskAfter.indexOf(true);
  const size = shellEnd === -1 ? plan.chunks.length : shellEnd + 1;

  if (size > 1) {
    reach.add("a shell of more than one chunk");
  }

  for (let index = size; index < plan.chunks.length; index += 1) {
    reach.add("a chunk after the shell");

    const fetched = plan.events.some((event) => {
      return event.before === index && event.kind === "fetch";
    });

    if (index > size && plan.macrotaskAfter[index - 1] !== true && fetched) {
      reach.add("data comes between two chunks of one macrotask");
    }
  }

  return size;
}

interface Place {
  readonly offset: number | undefined;
  readonly dataUpToChunk: number;
  readonly cutoff: number;
}

function shellPlace(
  plan: Plan,
  points: readonly number[],
  size: number,
  reach: Set<string>
): Place {
  const last = size - 1;
  const shell = plan.chunks.slice(0, size).join("");
  const headClose = plan.document ? shell.indexOf("</head>") : -1;

  // A page is known to be a document or not once its first tag closes; until then no place
  // is safe, and a page that is not a document takes its shell's data at its start.
  const decided = shell.includes(">");

  const offset =
    headClose === -1
      ? points.find((point) => {
          return decided && point <= shell.length;
        })
      : headClose;

  // The shell goes out in the macrotask after its last chunk, or at the end if none comes.
  const endsInMacrotask = plan.macrotaskAfter[last] === true;

  if (!endsInMacrotask) {
    reach.add("a shell that ends with the response");
  }

  if (offset === undefined) {
    reach.add("a shell with no place for a script");
  }

  if (headClose === -1) {
    reach.add(plan.document ? "a shell cut before </head>" : "a page that is not a document");
  }

  return { offset, dataUpToChunk: endsInMacrotask ? last : plan.chunks.length, cutoff: 0 };
}

function chunkPlace(
  plan: Plan,
  points: readonly number[],
  chunk: number,
  reach: Set<string>
): Place {
  const start = plan.chunks.slice(0, chunk).join("").length;
  const end = start + (plan.chunks[chunk]?.length ?? 0);

  const offset = points.find((point) => {
    return point >= start && point <= end;
  });

  if (offset === undefined) {
    reach.add("a chunk with no place for a script");
  } else if (offset > start) {
    reach.add("a chunk that starts inside a tag");
  }

  return { offset, dataUpToChunk: chunk, cutoff: start };
}

interface Carried {
  readonly items: readonly PlannedEvent[];
  // The entries the server holds back: failed or invalidated after their latest fetch.
  readonly stopped: readonly PushedItem[];
}

// Two fetches in one millisecond have the same time, so the time alone does not tell their data
// apart.
function isSameData(a: PlannedEvent, b: PlannedEvent): boolean {
  return (
    a.at === b.at &&
    differs(
      "pushes",
      FLUSHES,
      recordOf(JSON.parse(a.text), "keep"),
      recordOf(JSON.parse(b.text), "keep"),
      ""
    ) === undefined
  );
}

function carriedBy(
  plan: Plan,
  dataUpToChunk: number,
  sent: Map<number, PlannedEvent>,
  reach: Set<string>
): Carried {
  const server = serverAfter(plan, dataUpToChunk);

  const items = [...server.values()].flatMap((entry) => {
    const { latest } = entry;

    if (latest === undefined || entry.blocked) {
      return [];
    }

    const last = sent.get(latest.id);

    if (last === undefined || !isSameData(last, latest)) {
      return [latest];
    }

    if (last !== latest) {
      reach.add("equal data of the same time is not sent again");
    }

    return [];
  });

  const stopped = [...server.values()].flatMap((entry) => {
    if (entry.latest !== undefined && entry.blocked && !sent.has(entry.latest.id)) {
      reach.add("held back before it was sent");
    }

    return entry.latest !== undefined && entry.blocked
      ? [{ key: keyOf(entry.latest.id), at: entry.latest.at }]
      : [];
  });

  if (stopped.length > 0) {
    reach.add("held back on the server");
  }

  for (const item of items) {
    const last = sent.get(item.id);

    if (last !== undefined) {
      reach.add(last.at === item.at ? "sent again with the same time" : "sent again");
    }

    sent.set(item.id, item);
  }

  return { items, stopped };
}

interface Planned {
  readonly scripts: readonly Script[];
  readonly blocked: BlockedExpectation;
}

interface StoppedRecord {
  readonly key: string;
  readonly at: number;
  readonly beforeScript: number;
}

function phaseOf(isShell: boolean, macrotaskFollows: boolean | undefined): Script["phase"] {
  if (!isShell) {
    return "later chunk";
  }

  return macrotaskFollows === true ? "shell timer" : "shell flush";
}

function splitBlocked(
  allStopped: readonly StoppedRecord[],
  sentScriptIndex: ReadonlyMap<string, number>
): BlockedExpectation {
  const never: PushedItem[] = [];
  const after: BlockedAfter[] = [];

  for (const entry of allStopped) {
    const sentIndex = sentScriptIndex.get(`${entry.key}\0${entry.at}`);

    if (sentIndex === undefined) {
      never.push({ key: entry.key, at: entry.at });
    } else if (entry.beforeScript > sentIndex) {
      after.push({ key: entry.key, at: entry.at, afterScript: sentIndex });
    }
  }

  return { never, after };
}

function isShellWritten(plan: Plan): boolean {
  return plan.ending === "close" || plan.macrotaskAfter.includes(true);
}

function scriptsOf(plan: Plan, reach: Set<string>): Planned {
  if (!isShellWritten(plan)) {
    reach.add("a response cancelled before its shell is written");

    return { scripts: [], blocked: { never: [], after: [] } };
  }

  const input = plan.chunks.join("");

  const shellSize = shellSizeOf(plan, reach);
  const sent = new Map<number, PlannedEvent>();
  const sentScriptIndex = new Map<string, number>();
  const scripts: Script[] = [];
  const allStopped: StoppedRecord[] = [];
  const points = safePoints(input, plan.document);

  for (let lastChunk = shellSize - 1; lastChunk < plan.chunks.length; lastChunk += 1) {
    const isShell = lastChunk === shellSize - 1;

    const { offset, dataUpToChunk, cutoff } = isShell
      ? shellPlace(plan, points, shellSize, reach)
      : chunkPlace(plan, points, lastChunk, reach);

    const { items, stopped } =
      offset === undefined
        ? { items: [], stopped: [] }
        : carriedBy(plan, dataUpToChunk, sent, reach);

    if (offset !== undefined && items.length === 0 && stopped.length > 0) {
      reach.add("a script place with only blocked entries");
    }

    for (const entry of stopped) {
      allStopped.push({ key: entry.key, at: entry.at, beforeScript: scripts.length });
    }

    if (offset !== undefined && items.length > 0) {
      const phase = phaseOf(isShell, plan.macrotaskAfter[lastChunk]);

      const pushed = items
        .map((item): PushedItem => {
          return { key: keyOf(item.id), at: item.at };
        })
        .toSorted(comparePushed);

      for (const entry of pushed) {
        sentScriptIndex.set(`${entry.key}\0${entry.at}`, scripts.length);
      }

      scripts.push({ offset, cutoff, phase, pushed, items });
    }
  }

  return { scripts, blocked: splitBlocked(allStopped, sentScriptIndex) };
}

function shouldWatchRefetch(history: History, draft: Plan): boolean {
  const { watch } = draft;

  if (watch === undefined) {
    return false;
  }

  if (history.watchDuringAction && history.write.kind === "remove entry") {
    return true;
  }

  return history.watchRefetch && history.write.kind === "none";
}

function planOf(history: History): Plan {
  const chunks = chunksOf(history);

  const macrotaskAfter = chunks.map((_, index) => {
    return history.macrotaskAfter[index] ?? false;
  });

  let at = T0;

  const events = history.events
    .map((event) => {
      return { ...event, before: Math.min(event.before, chunks.length) };
    })
    .toSorted((a, b) => {
      return a.before - b.before;
    })
    .map((event): PlannedEvent => {
      at += event.gap;

      return {
        id: event.id,
        before: event.before,
        kind: event.kind,
        text: jsonText(event.response),
        at,
      };
    });

  const priors = history.priors.map((prior) => {
    return { kind: prior.kind, at: T0 + prior.at };
  });

  const watch =
    history.watch !== "none" &&
    priors[history.watch]?.kind === "data" &&
    (history.write.kind === "none" ||
      (history.watchDuringAction &&
        history.write.kind === "remove entry" &&
        history.write.id === history.watch))
      ? history.watch
      : undefined;

  const draft: Plan = {
    document: history.document,
    chunks,
    macrotaskAfter,
    ending: history.ending,
    nonce: history.nonce === "none" ? undefined : history.nonce,
    serialize: history.serialize,
    events,
    priors,
    receiveBefore: history.receiveBefore,
    write: history.write,
    scriptGap: history.scriptGap,
    readAfter: history.readAfter,
    mountAfter: history.mountAfter,
    queryGcTime: history.definitionGcTime === "absent" ? GC_TIME : history.definitionGcTime,
    watch,
    watchDuringAction: watch !== undefined && history.watchDuringAction,
    watchRefetch: false,
  };

  return { ...draft, watchRefetch: shouldWatchRefetch(history, draft) };
}

interface Held {
  where: "query" | "received";
  data: { readonly recorded: Recorded; readonly at: number } | undefined;
  touched: number;
  source: "browser" | "server";
  invalidated: boolean;
  removed?: true;
  // Previous touched time when newer server data replaced an existing cache entry.
  replacedFrom?: number;
  // Whether a write read it out of the received data.
  readByWrite: boolean;
}

interface WriteRule {
  // Whether the write passes one entry, which reads it as `get` does.
  readonly names: boolean;
  // What it does to every entry nobody has read yet, whatever its scope, and the state that
  // records it.
  readonly unread: "invalidate" | "leave" | "drop";
  readonly reach: (typeof STATES)[number];
  // What it does to the entries in its scope that the cache holds.
  readonly effect: "invalidate" | "set" | "remove";
}

const WRITE_RULES: Record<Exclude<BrowserWrite["kind"], "none">, WriteRule> = {
  "invalidate all": {
    names: false,
    unread: "invalidate",
    reach: "an invalidate reaches unread data",
    effect: "invalidate",
  },
  "invalidate entry": {
    names: true,
    unread: "invalidate",
    reach: "an invalidate reaches unread data",
    effect: "invalidate",
  },
  "set definition": {
    names: false,
    unread: "invalidate",
    reach: "a set over the definition reaches unread data",
    effect: "set",
  },
  "set entry": {
    names: true,
    unread: "leave",
    reach: "a set on one entry beside unread data",
    effect: "set",
  },
  "remove entry": {
    names: true,
    unread: "leave",
    reach: "a remove on one entry beside unread data",
    effect: "remove",
  },
  clear: { names: false, unread: "drop", reach: "clear() drops unread data", effect: "remove" },
};

function planReach(plan: Plan, failing: Script | undefined, reach: Set<string>): void {
  if (failing !== undefined) {
    reach.add("serialize throws");

    if (failing.phase === "shell timer") {
      reach.add("serialize throws in the shell");
    }

    if (failing.phase === "shell flush") {
      reach.add("serialize throws at stream end");
    }
  }

  if (plan.nonce !== undefined) {
    reach.add("a nonce");
  }

  if (plan.ending === "cancel") {
    reach.add("a cancelled response");
  }

  if (
    plan.events.some((event) => {
      return event.before === plan.chunks.length && event.kind === "fetch";
    })
  ) {
    reach.add("fetched after the last chunk");
  }

  if (
    plan.events.some((event) => {
      return event.kind === "fail";
    })
  ) {
    reach.add("failed on the server");
  }

  const fetched = new Set<number>();

  for (const event of plan.events) {
    if (event.kind === "fetch") {
      fetched.add(event.id);
    } else if (event.kind === "remove" && fetched.has(event.id)) {
      reach.add("removed while observed on the server");
      fetched.delete(event.id);
    } else {
      fetched.delete(event.id);
    }
  }
}

// What the browser holds before the first script: its own writes and failed fetches.
function priorsOf(plan: Plan): Map<number, Held> {
  const held = new Map<number, Held>();

  for (const prior of plan.priors.toSorted((a, b) => {
    return a.at - b.at;
  })) {
    const id = plan.priors.indexOf(prior);

    if (prior.kind !== "none") {
      held.set(id, {
        where: "query",
        data: prior.kind === "data" ? { recorded: { date: prior.at }, at: prior.at } : undefined,
        touched: prior.at,
        source: "browser",
        invalidated: false,
        readByWrite: false,
      });
    }
  }

  return held;
}

function expectedStream(
  plan: Plan,
  scripts: readonly Script[],
  failing: Script | undefined
): Expected["stream"] {
  const nonce = plan.nonce ?? null;
  const text = isShellWritten(plan) ? plan.chunks.join("").slice(0, failing?.cutoff) : "";
  const parsed = parseHtml(wrapHtml(text, plan.document));

  return {
    ended: failing === undefined ? "ended" : `failed: Error: ${SERIALIZE_ERROR}`,
    text,
    mode: parsed.mode,
    tree: parsed.tree,
    offsets: scripts.map((script) => {
      return script.offset;
    }),
    nonces: scripts.map(() => {
      return nonce;
    }),
    emptyChunks: 0,
    timers: 0,
  };
}

// The holding: the cache drops an unread received entry after the client's gcTime, and an entry in
// the cache after its definition's gcTime.
function expire(
  held: Map<number, Held>,
  now: number,
  reach: Set<string>,
  queryGcTime: number,
  pinned?: number
): void {
  for (const [id, record] of held) {
    const gc = record.where === "received" ? GC_TIME : queryGcTime;

    if (id !== pinned && record.touched + gc <= now) {
      held.delete(id);

      if (record.where === "received") {
        reach.add("received data dropped unread");
      }

      if (record.where === "query" && record.data === undefined) {
        reach.add("failed prior expires before arrival");
      }

      if (
        record.where === "query" &&
        record.data !== undefined &&
        queryGcTime < GC_TIME &&
        record.touched + GC_TIME > now
      ) {
        reach.add("a cached entry expires at its definition's gcTime");
      }

      if (record.readByWrite) {
        reach.add("data a write read is collected");
      }
    }
  }
}

function arrivalReach(record: Held | undefined, item: PlannedEvent, reach: Set<string>): void {
  if (record?.source === "browser" && record.data !== undefined) {
    reach.add(
      record.data.at === item.at ? "same time on both sides" : "server newer than the browser"
    );
  }

  if (record?.source === "server" && record.data?.at === item.at) {
    reach.add("an arrival with the time of the one before");
  }

  if (record !== undefined && record.data === undefined) {
    reach.add("received after a failed fetch");
  }

  if (record?.where === "received") {
    reach.add("received twice before a read");
  }

  if (record?.invalidated === true && record.data !== undefined) {
    reach.add("an arrival after an invalidate");
  }

  if (item.text.includes('"__proto__":')) {
    reach.add("proto key");
  }

  if (item.text.includes("-0")) {
    reach.add("negative zero");
  }

  if (item.text.includes("</script>")) {
    reach.add("script end tag in data");
  }

  if (item.text.includes("<!--")) {
    reach.add("html comment opener in data");
  }
}

// The arrival: the cache takes received data unless it holds data for the entry from a later time.
function arrive(
  held: Map<number, Held>,
  item: PlannedEvent,
  arrival: number,
  reach: Set<string>
): void {
  const record = held.get(item.id);

  if (record?.data !== undefined && record.data.at > item.at) {
    if (record.source === "browser") {
      reach.add("browser newer than the server");
    } else if (record.where === "received") {
      reach.add("an older arrival after a newer one");
    }

    return;
  }

  arrivalReach(record, item, reach);

  // The round trip: JSON.parse of the text, with -0 as 0.
  const recorded = recordOf(JSON.parse(item.text), "as zero");

  if (
    record?.where === "query" &&
    record.source === "server" &&
    record.data !== undefined &&
    differs("cache", ARRIVAL, recorded, record.data.recorded, "") === undefined
  ) {
    reach.add("a cached entry receives equal server data again");
  }

  // Data that replaces the browser's clears an invalidate.
  const base: Held = {
    where: record?.where ?? "received",
    data: { recorded, at: item.at },
    touched: arrival,
    source: "server",
    invalidated: false,
    readByWrite: false,
  };

  held.set(
    item.id,
    record?.where === "query" && record.data !== undefined
      ? { ...base, replacedFrom: record.touched }
      : base
  );
}

// The write: it reads the entry it names, invalidates or drops the data nobody has read yet when its
// rule says so, and then acts on the entries in its scope that the cache holds. Returns the entries
// it dropped: nothing in the browser shows an entry yet.
function applyWrite(
  held: Map<number, Held>,
  write: BrowserWrite,
  at: number,
  reach: Set<string>,
  pinned?: number
): number[] {
  const rule = write.kind === "none" ? undefined : WRITE_RULES[write.kind];

  if (rule === undefined) {
    return [];
  }

  const named = rule.names ? held.get(write.id) : undefined;

  if (named?.where === "received") {
    named.where = "query";
    named.touched = at;
    named.readByWrite = true;
  }

  const dropped: number[] = [];

  for (const [id, record] of held) {
    const inScope = !rule.names || id === write.id;

    if (record.where === "received") {
      record.invalidated ||= rule.unread === "invalidate";
      reach.add(rule.reach);
    }

    if (
      (record.where === "received" && rule.unread === "drop") ||
      (record.where === "query" && inScope && rule.effect === "remove")
    ) {
      if (id === pinned) {
        record.removed = true;
      } else {
        held.delete(id);
        dropped.push(id);
      }
    } else if (record.where === "query" && inScope) {
      if (rule.effect === "invalidate") {
        record.invalidated = true;
      } else if (record.data !== undefined) {
        // The updater writes the browser's own kind of data: a Date of the write's time.
        record.data = { recorded: { date: at }, at };
        record.touched = at;
        record.source = "browser";
        record.invalidated = false;
      }
    }
  }

  return dropped;
}

// The scripts run in order, spaced in time. A script that runs before receiveQueryData waits in the
// queue, and its data arrives with receiveQueryData; the write comes after receiveQueryData at the
// same script. Returns the time of the last script.
function replayScripts(
  plan: Plan,
  scripts: readonly Script[],
  held: Map<number, Held>,
  reach: Set<string>
): number {
  const runAt = scripts.map((_, index) => {
    return BROWSER_START + index * plan.scriptGap;
  });

  const last = runAt.at(-1) ?? BROWSER_START;
  const receivePosition = Math.min(plan.receiveBefore, scripts.length);
  const writePosition = Math.min(plan.write.before, scripts.length);

  if (plan.receiveBefore > 0 && plan.receiveBefore < scripts.length) {
    reach.add("received between scripts");
  }

  const queued: PlannedEvent[] = [];
  // The entries a write dropped, until data for them arrives again.
  const dropped = new Set<number>();

  const droppedByClear = new Set<number>();

  const arriveAll = (items: readonly PlannedEvent[], at: number) => {
    for (const item of items) {
      if (dropped.delete(item.id)) {
        reach.add("data arrives again after a write dropped it");
      }

      if (droppedByClear.delete(item.id) && plan.queryGcTime < GC_TIME) {
        reach.add("clear() drops a browser prior before arrival");
      }

      arrive(held, item, at, reach);
    }
  };

  for (const position of [...scripts.keys(), scripts.length]) {
    const at = runAt[position] ?? last;

    if (position === receivePosition) {
      expire(held, at, reach, plan.queryGcTime, plan.watch);
      arriveAll(queued, at);
    }

    if (position === writePosition) {
      expire(held, at, reach, plan.queryGcTime, plan.watch);

      const priorQueries =
        plan.write.kind === "clear"
          ? [...held.entries()].flatMap(([id, record]) => {
              return record.where === "query" ? [id] : [];
            })
          : [];

      for (const id of applyWrite(held, plan.write, at, reach, plan.watch)) {
        dropped.add(id);

        if (priorQueries.includes(id)) {
          droppedByClear.add(id);
        }
      }
    }

    const items = scripts[position]?.items ?? [];

    if (position < receivePosition) {
      queued.push(...items);
    } else {
      expire(held, at, reach, plan.queryGcTime, plan.watch);
      arriveAll(items, at);
    }
  }

  return last;
}

function watchedAfter(
  plan: Plan,
  held: Map<number, Held>,
  last: number,
  reach: Set<string>
): Pick<Expected, "watched" | "watchedDuringRefetch"> {
  const record = plan.watch === undefined ? undefined : held.get(plan.watch);

  if (plan.watch === undefined || record === undefined) {
    return { watched: undefined, watchedDuringRefetch: undefined };
  }

  record.touched = last;

  if (record.source === "server") {
    reach.add("mounted component sees received data");

    if (plan.watchDuringAction) {
      reach.add("received data held during an Action");
    }
  }

  if (record.removed) {
    held.delete(plan.watch);
  }

  const refetching = plan.watchRefetch && plan.write.kind === "none";
  const before = record.data?.recorded;

  if (refetching) {
    if (record.source === "server") {
      reach.add("received data arrives during a refetch");
    }

    record.data = { recorded: { date: last }, at: last };
    record.source = "browser";
    record.invalidated = false;
  }

  const after = record.data?.recorded;

  return {
    watchedDuringRefetch:
      refetching && before !== undefined ? { data: before, isFetching: true } : undefined,
    watched: after === undefined ? undefined : { data: after, isFetching: false },
  };
}

function model(plan: Plan): Expected {
  const reach = new Set<string>();
  const planned = scriptsOf(plan, reach);
  // A serialize that throws fails the response at the first script that has data to carry.
  const failing = plan.serialize === "throws" ? planned.scripts[0] : undefined;
  const scripts = failing === undefined ? planned.scripts : [];

  const blocked: BlockedExpectation =
    failing === undefined ? planned.blocked : { never: [], after: [] };

  planReach(plan, failing, reach);

  // The browser's clock: prior writes, arrivals and the write, the read, the mount.
  const held = priorsOf(plan);

  const priorWatched =
    plan.watch !== undefined && plan.watchDuringAction
      ? held.get(plan.watch)?.data?.recorded
      : undefined;

  const watchedDuringAction =
    priorWatched === undefined ? undefined : { data: priorWatched, isFetching: plan.watchRefetch };

  const last = replayScripts(plan, scripts, held, reach);
  const { watched, watchedDuringRefetch } = watchedAfter(plan, held, last, reach);

  const readAt = last + plan.readAfter;
  expire(held, readAt, reach, plan.queryGcTime);

  const sources: ("browser" | "server" | "none")[] = [];
  const cache: Recorded[] = [];

  for (const id of IDS) {
    const record = held.get(id);

    if (record?.where === "received") {
      record.where = "query";
      record.touched = readAt;
    }

    if (
      record?.where === "query" &&
      record.replacedFrom !== undefined &&
      record.replacedFrom + plan.queryGcTime <= readAt
    ) {
      reach.add("replacing a cached entry resets its gcTime");
    }

    sources.push(record?.data === undefined ? "none" : record.source);
    cache.push(record?.data === undefined ? { absent: true } : record.data.recorded);
  }

  // The holding: fresh for staleTime from the data's time unless invalidated; no data means a fetch.
  const mountAt = readAt + plan.mountAfter;
  expire(held, mountAt, reach, plan.queryGcTime);

  const fetches = IDS.map((id) => {
    const record = held.get(id);
    const data = record?.data;
    const age = data === undefined ? undefined : mountAt - data.at;

    const stale =
      data === undefined ||
      record?.invalidated === true ||
      (age !== undefined && age >= STALE_TIME);

    if (data !== undefined && stale) {
      reach.add("stale at mount");
    }

    if (data !== undefined && record?.invalidated === false && age === STALE_TIME - 1) {
      reach.add("fresh 1ms before staleTime");
    }

    if (data !== undefined && record?.invalidated === false && age === STALE_TIME) {
      reach.add("stale at exact staleTime");
    }

    return stale ? 1 : 0;
  });

  return {
    stream: expectedStream(plan, scripts, failing),
    pushes: scripts.map((script) => {
      return script.pushed;
    }),
    blocked,
    sources,
    cache,
    watched,
    watchedDuringRefetch,
    watchedDuringAction,
    fetches,
    reach: [...reach],
  };
}

// React warns about act() in an environment that does not declare itself a test environment.
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const INJECTED = new RegExp(
  String.raw`<script(?: nonce="(?<nonce>[^"]*)")?>\(self\.${INBOX}\|\|=\[\]\)\.push\(.*?\);document\.currentScript\.remove\(\)<\/script>`,
  "gsu"
);

interface Receiver {
  readonly push: (batch: unknown) => void;
}

function isReceiver(value: unknown): value is Receiver {
  return isObject(value) && "push" in value && typeof value.push === "function";
}

interface InboxHolder {
  [INBOX]?: unknown;
}

// SAFETY: the driver checks what the scripts and receiveQueryData store before it uses it.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const shared = globalThis as InboxHolder;

const responses = new Map<number, string | null>();
const browserFetches = [0, 0, 0];
let browserFails = false;
let browserPendingId: number | undefined;
let browserPendingAnswer: (() => void) | undefined;

const serverQueries = defineQueries("oracle-ssr", {
  detail: (id: number): unknown => {
    const text = responses.get(id);

    if (text === null || text === undefined) {
      throw new Error(`the API failed for ${id}`);
    }

    return JSON.parse(text);
  },
});

const browserDetailFn = async (
  id: number,
  { signal }: { readonly signal: AbortSignal }
): Promise<Date> => {
  browserFetches[id] = (browserFetches[id] ?? 0) + 1;

  if (browserPendingId === id) {
    const pending = Promise.withResolvers<Date>();

    const finish = () => {
      pending.resolve(new Date(Date.now()));
    };

    browserPendingAnswer = finish;
    signal.addEventListener("abort", finish, { once: true });

    return await pending.promise;
  }

  if (browserFails) {
    throw new Error(`the browser's fetch failed for ${id}`);
  }

  return new Date(0);
};

const browserQueries = defineQueries("oracle-ssr", { detail: browserDetailFn });

const browserQueriesShort = defineQueries("oracle-ssr", {
  detail: { fn: browserDetailFn, gcTime: SHORT_GC_TIME },
});

type BrowserQueries = typeof browserQueries | typeof browserQueriesShort;

function browserQueriesFor(plan: Plan): BrowserQueries {
  return plan.queryGcTime === SHORT_GC_TIME ? browserQueriesShort : browserQueries;
}

const batchSchema = v.array(v.object({ key: v.string(), at: v.number() }));

async function flushMicrotasks(times = 20): Promise<void> {
  if (times > 0) {
    await Promise.resolve();
    await flushMicrotasks(times - 1);
  }
}

async function readAll(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  parts: Uint8Array[]
): Promise<void> {
  const { done, value } = await reader.read();

  if (!done) {
    parts.push(value);
    await readAll(reader, parts);
  }
}

function ServerObserved({ id }: { readonly id: number }): ReactNode {
  useQuery({ ...serverQueries.detail(id), staleTime: Infinity });

  return null;
}

async function observeOnServer(
  server: QueryClient,
  id: number,
  serverRoots: Map<number, Root>
): Promise<void> {
  if (serverRoots.has(id)) {
    return;
  }

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  serverRoots.set(id, root);

  await act(async () => {
    root.render(
      <QueryProvider client={server}>
        <Suspense fallback={null}>
          <ServerObserved id={id} />
        </Suspense>
      </QueryProvider>
    );
    await flushMicrotasks();
  });
}

function unobserveOnServer(server: QueryClient, id: number, serverRoots: Map<number, Root>): void {
  const root = serverRoots.get(id);

  if (root === undefined) {
    return;
  }

  serverRoots.delete(id);
  act(() => {
    root.unmount();
  });
  server.remove(serverQueries.detail(id));
}

async function serverEvents(
  server: QueryClient,
  plan: Plan,
  before: number,
  serverRoots: Map<number, Root>,
  validData: Set<number>
): Promise<void> {
  const due = plan.events.filter((event) => {
    return event.before === before;
  });

  await inOrder(due.values(), async (event) => {
    vi.setSystemTime(event.at);
    const entry = serverQueries.detail(event.id);

    if (event.kind === "remove") {
      if (validData.has(event.id)) {
        await observeOnServer(server, event.id, serverRoots);
      }

      server.remove(entry);
      validData.delete(event.id);

      return;
    }

    unobserveOnServer(server, event.id, serverRoots);

    if (event.kind === "invalidate") {
      await server.invalidate(entry);
      validData.delete(event.id);
    } else {
      responses.set(event.id, event.kind === "fetch" ? event.text : null);
      await server.query({ ...entry, staleTime: 0 }).catch(() => {});

      if (event.kind === "fetch") {
        validData.add(event.id);
      } else {
        validData.delete(event.id);
      }
    }
  });
}

interface InjectOptions {
  serialize?: (value: unknown) => string;
  nonce?: string;
}

interface Served {
  readonly html: string;
  readonly ended: string;
  readonly emptyChunks: number;
  readonly timers: number;
}

async function serve(plan: Plan): Promise<Served> {
  vi.stubGlobal("window", undefined);
  const server = createTestClient();
  vi.unstubAllGlobals();

  const options: InjectOptions = {};

  if (plan.nonce !== undefined) {
    options.nonce = plan.nonce;
  }

  if (plan.serialize === "throws") {
    options.serialize = () => {
      throw new Error(SERIALIZE_ERROR);
    };
  }

  const { readable, writable } = injectQueryData(server, options);
  const reader = readable.getReader();
  const parts: Uint8Array[] = [];

  const readToEnd = async () => {
    try {
      await readAll(reader, parts);

      return "ended";
    } catch (error) {
      return `failed: ${String(error)}`;
    }
  };

  const reading = readToEnd();

  const writer = writable.getWriter();
  const serverRoots = new Map<number, Root>();
  const validData = new Set<number>();

  try {
    await inOrder(plan.chunks.entries(), async ([index, chunk]) => {
      await serverEvents(server, plan, index, serverRoots, validData);
      void writer.write(encoder.encode(chunk)).catch(() => {});
      await flushMicrotasks();

      if (plan.macrotaskAfter[index] === true) {
        vi.advanceTimersByTime(0);
        await flushMicrotasks();
      }
    });

    await serverEvents(server, plan, plan.chunks.length, serverRoots, validData);

    if (plan.ending === "cancel") {
      await reader.cancel().catch(() => {});
    } else {
      void writer.close().catch(() => {});
    }

    const settled = await withinTurns(reading, 50);
    const ended = settled ? await reading : "stuck";

    return {
      html: decoder.decode(
        new Uint8Array(
          parts.flatMap((part) => {
            return [...part];
          })
        )
      ),
      ended,
      emptyChunks: parts.filter((part) => {
        return part.length === 0;
      }).length,
      timers: vi.getTimerCount(),
    };
  } finally {
    for (const root of serverRoots.values()) {
      act(() => {
        root.unmount();
      });
    }

    serverRoots.clear();
    server.clear();
    document.body.replaceChildren();
  }
}

function advanceTo(time: number): void {
  vi.advanceTimersByTime(Math.max(0, time - Date.now()));
}

async function prepareBrowser(
  browser: QueryClient,
  plan: Plan,
  queries: BrowserQueries
): Promise<void> {
  const inTimeOrder = IDS.map((id) => {
    return { id, prior: plan.priors[id] ?? { kind: "none" as const, at: T0 } };
  }).toSorted((a, b) => {
    return a.prior.at - b.prior.at;
  });

  await inOrder(inTimeOrder.values(), async ({ id, prior }) => {
    advanceTo(prior.at);
    const entry = queries.detail(id);

    if (prior.kind === "data") {
      browser.set(entry, new Date(prior.at));
    }

    if (prior.kind === "failed") {
      browserFails = true;
      await browser.query(entry).catch(() => {});
      browserFails = false;
      await browser.invalidate(entry);
    }
  });
}

function updater(): Date {
  return new Date(Date.now());
}

// The browser's write. Synchronous writes return undefined so a following script runs in the same
// turn without flushing pending notifications first.
function writeIn(
  browser: QueryClient,
  write: BrowserWrite,
  queries: BrowserQueries
): Promise<void> | undefined {
  const entry = queries.detail(write.id);

  switch (write.kind) {
    case "invalidate all": {
      return browser.invalidate();
    }

    case "invalidate entry": {
      return browser.invalidate(entry);
    }

    case "set definition": {
      browser.set(queries.detail, updater);

      return undefined;
    }

    case "set entry": {
      browser.set(entry, updater);

      return undefined;
    }

    case "remove entry": {
      browser.remove(entry);

      return undefined;
    }

    case "clear": {
      browser.clear();

      return undefined;
    }

    case "none": {
      return undefined;
    }

    default: {
      return undefined;
    }
  }
}

async function receiveAll(
  browser: QueryClient,
  scripts: readonly InjectedScript[],
  plan: Plan,
  queries: BrowserQueries
): Promise<PushedItem[][]> {
  const pushes: PushedItem[][] = [];
  let receiver: unknown;

  const record = (batch: unknown) => {
    pushes.push(
      v
        .parse(batchSchema, batch)
        .map(({ key, at }): PushedItem => {
          return { key, at };
        })
        .toSorted(comparePushed)
    );
  };

  // Before receiveQueryData, a script queues its batch; the driver reads the queue's new item.
  const receive = () => {
    receiveQueryData(browser);
    receiver = shared[INBOX];

    shared[INBOX] = {
      push: (batch: unknown) => {
        record(batch);

        if (!isReceiver(receiver)) {
          throw new TypeError("receiveQueryData left no receiver");
        }

        receiver.push(batch);
      },
    };
  };

  await inOrder(scripts.entries(), async ([index, script]) => {
    advanceTo(BROWSER_START + index * plan.scriptGap);

    if (index === plan.receiveBefore) {
      receive();
    }

    if (index === plan.write.before) {
      const writing = writeIn(browser, plan.write, queries);

      if (writing !== undefined) {
        await writing;
      }
    }

    if (script.verdict === "run") {
      const queue = shared[INBOX];
      const queued = isList(queue) ? queue.length : 0;
      vi.stubGlobal("self", globalThis);
      vi.stubGlobal("document", { currentScript: { remove: () => {} } });

      try {
        runInThisContext(script.text);
      } finally {
        vi.unstubAllGlobals();
      }

      const after = shared[INBOX];

      if (isList(after) && after.length > queued) {
        record(after.at(-1));
      }
    }
  });

  advanceTo(BROWSER_START + Math.max(0, scripts.length - 1) * plan.scriptGap);

  if (plan.receiveBefore >= scripts.length) {
    receive();
  }

  if (plan.write.before >= scripts.length) {
    const writing = writeIn(browser, plan.write, queries);

    if (writing !== undefined) {
      await writing;
    }
  }

  return pushes;
}

function Shown({
  id,
  queries,
}: {
  readonly id: number;
  readonly queries: BrowserQueries;
}): ReactNode {
  const { confirmed } = useQuery(queries.detail(id));

  return <p>{confirmed === undefined ? "empty" : "shown"}</p>;
}

function Watched({
  id,
  queries,
  onCommit,
}: {
  readonly id: number;
  readonly queries: BrowserQueries;
  readonly onCommit: (view: WatchedView) => void;
}): ReactNode {
  const entry = queries.detail(id);
  const { data } = useQuery(entry);
  const isFetching = useIsFetching(entry);

  useLayoutEffect(() => {
    onCommit({ data: recordOf(data, "keep"), isFetching });
  }, [data, isFetching, onCommit]);

  return null;
}

type StartAction = (action: () => Promise<void>) => void;

interface StarterRef {
  current: StartAction | undefined;
}

function ActionStarter({ starterRef }: { readonly starterRef: StarterRef }): ReactNode {
  const [, startTransition] = useTransition();

  useLayoutEffect(() => {
    starterRef.current = startTransition;
  });

  return null;
}

async function mountWatched(
  browser: QueryClient,
  id: number,
  queries: BrowserQueries,
  onCommit: (view: WatchedView) => void,
  starterRef: StarterRef
): Promise<Root> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(
      <QueryProvider client={browser}>
        <Suspense fallback={null}>
          <Watched id={id} queries={queries} onCommit={onCommit} />
        </Suspense>
        <ActionStarter starterRef={starterRef} />
      </QueryProvider>
    );
    await flushMicrotasks();
  });

  return root;
}

async function startWatchedRefetch(
  browser: QueryClient,
  id: number,
  queries: BrowserQueries
): Promise<void> {
  browserPendingId = id;
  const entry = queries.detail(id);
  await act(async () => {
    void browser.invalidate(entry);
    await flushMicrotasks();
  });
  browserPendingId = undefined;
}

async function mountAll(
  browser: QueryClient,
  queries: BrowserQueries,
  roots: Root[]
): Promise<number[]> {
  browserFetches.fill(0);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  await act(async () => {
    root.render(
      <QueryProvider client={browser}>
        {IDS.map((id) => {
          return (
            <Suspense key={id} fallback={null}>
              <Shown id={id} queries={queries} />
            </Suspense>
          );
        })}
      </QueryProvider>
    );
    await flushMicrotasks();
  });

  return [...browserFetches];
}

async function drive(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
  mount: boolean
): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(T0);
  const restoreReact = isolateReact();
  const roots: Root[] = [];
  let browser: QueryClient | undefined;
  let deferred: PromiseWithResolvers<undefined> | undefined;

  try {
    responses.clear();
    const { html, ended, emptyChunks, timers } = await serve(plan);
    const parsed = parseHtml(wrapHtml(html, plan.document));
    let stripped = 0;

    const offsets = [...html.matchAll(INJECTED)].map((match) => {
      const offset = match.index - stripped;
      stripped += match[0].length;

      return offset;
    });

    observe("stream", {
      ended,
      text: html.replaceAll(INJECTED, ""),
      mode: parsed.mode,
      tree: parsed.tree,
      offsets,
      nonces: parsed.scripts.map((script) => {
        return script.nonce;
      }),
      emptyChunks,
      timers,
    });

    vi.setSystemTime(T0);
    const queries = browserQueriesFor(plan);
    browser = createTestClient({ queries: { staleTime: STALE_TIME, gcTime: GC_TIME } });
    await prepareBrowser(browser, plan, queries);

    let watched: WatchedView | undefined;
    let watchRoot: Root | undefined;
    const starterRef: StarterRef = { current: undefined };

    if (plan.watch !== undefined) {
      watchRoot = await mountWatched(
        browser,
        plan.watch,
        queries,
        (view) => {
          watched = view;
        },
        starterRef
      );
      roots.push(watchRoot);
    }

    if (plan.watchRefetch && plan.watch !== undefined) {
      await startWatchedRefetch(browser, plan.watch, queries);
    }

    if (plan.watchDuringAction) {
      const open = Promise.withResolvers<undefined>();
      deferred = open;
      await act(async () => {
        starterRef.current?.(async () => {
          await open.promise;
        });
        await flushMicrotasks();
      });
    }

    let pushes: PushedItem[][] = [];

    if (watchRoot === undefined) {
      pushes = await receiveAll(browser, parsed.scripts, plan, queries);
    } else {
      const activeBrowser = browser;
      await act(async () => {
        pushes = await receiveAll(activeBrowser, parsed.scripts, plan, queries);
        await flushMicrotasks();
      });
    }

    observe("pushes", pushes);

    if (plan.watchDuringAction) {
      observe("watchedDuringAction", watched);
      await act(async () => {
        deferred?.resolve(undefined);
        deferred = undefined;
        await flushMicrotasks();
      });
    }

    if (plan.watchRefetch && plan.write.kind === "none") {
      observe("watchedDuringRefetch", watched);
      await act(async () => {
        browserPendingAnswer?.();
        browserPendingAnswer = undefined;
        await flushMicrotasks();
      });
    }

    if (watchRoot !== undefined) {
      observe("watched", watched);
      act(() => {
        watchRoot.unmount();
      });
      roots.pop();
    }

    const readAt =
      BROWSER_START + Math.max(0, parsed.scripts.length - 1) * plan.scriptGap + plan.readAfter;

    advanceTo(readAt);
    const client = browser;

    observe(
      "cache",
      IDS.map((id) => {
        return recordOf(client.get(queries.detail(id)), "keep");
      })
    );

    if (mount) {
      advanceTo(readAt + plan.mountAfter);
      observe("fetches", await mountAll(browser, queries, roots));
    }
  } catch (error) {
    observe("crash", String(error));
  } finally {
    browserPendingId = undefined;
    browserPendingAnswer?.();
    browserPendingAnswer = undefined;

    if (deferred !== undefined) {
      await act(async () => {
        deferred?.resolve(undefined);
        deferred = undefined;
        await flushMicrotasks();
      });
    }

    for (const root of roots) {
      act(() => {
        root.unmount();
      });
    }

    document.body.replaceChildren();
    browser?.clear();
    Reflect.deleteProperty(globalThis, INBOX);
    restoreReact();
    vi.useRealTimers();
  }
}

// The checks. Each law reads its checkpoint; a crash breaks every law.

interface StreamView {
  readonly ended: string;
  readonly text: string;
  readonly mode: string;
  readonly tree: string;
  readonly offsets: readonly number[];
  readonly nonces: readonly (string | null)[];
  readonly emptyChunks: number;
  readonly timers: number;
}

function isStreamView(value: unknown): value is StreamView {
  return isObject(value);
}

function observed(observations: readonly Observation[], checkpoint: string) {
  return observations.find((observation) => {
    return observation.checkpoint === checkpoint;
  })?.value;
}

function itemOf(list: unknown, index: number) {
  return isList(list) ? list[index] : undefined;
}

// Where an observed value came from: the browser's own data is a Date, which JSON never makes.
function sourceOf(recorded: unknown): "browser" | "server" | "none" | "missing" {
  if (recorded === undefined) {
    return "missing";
  }

  if (isObject(recorded) && "date" in recorded) {
    return "browser";
  }

  return isObject(recorded) && "absent" in recorded ? "none" : "server";
}

function crashed(observations: readonly Observation[], law: string): Verdict | undefined {
  const crash = observed(observations, "crash");

  return crash === undefined
    ? undefined
    : violation("crash", "production threw", law, { actual: crash, expected: undefined });
}

const ROUND_TRIP = "round trip";
const ARRIVAL = "arrival and holding";
const FLUSHES = "flushes";
const FAILURES = "failures";
const HTML = "the HTML";

function checkRoundTrip(
  _: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const crash = crashed(observations, ROUND_TRIP);

  if (crash !== undefined) {
    return crash;
  }

  const cache = observed(observations, "cache");

  for (const id of IDS) {
    const actual = itemOf(cache, id);

    if (expected.sources[id] === "server" && sourceOf(actual) === "server") {
      const verdict = differs(
        "cache",
        ROUND_TRIP,
        actual,
        expected.cache[id],
        `entry ${id} holds a value other than JSON.parse of what the server's fn parsed`
      );

      if (verdict !== undefined) {
        return verdict;
      }
    }
  }

  return pass;
}

function checkArrival(_: Plan, observations: readonly Observation[], expected: Expected): Verdict {
  const crash = crashed(observations, ARRIVAL);

  if (crash !== undefined) {
    return crash;
  }

  const cache = observed(observations, "cache");

  for (const id of IDS) {
    const actual = itemOf(cache, id);
    const source = sourceOf(actual);
    const owed = expected.sources[id];

    // Which data won is this law's; the value of server data is the round trip's.
    const verdict = differs(
      "cache",
      ARRIVAL,
      source === "server" ? "server" : actual,
      owed === "server" ? "server" : expected.cache[id],
      `entry ${id} keeps the wrong data, or keeps data past gcTime, or drops it before`
    );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  if (expected.watchedDuringAction !== undefined) {
    const verdict = differs(
      "watchedDuringAction",
      ARRIVAL,
      observed(observations, "watchedDuringAction"),
      expected.watchedDuringAction,
      "a mounted component showed received data before the running Action ended"
    );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  if (expected.watchedDuringRefetch !== undefined) {
    const verdict = differs(
      "watchedDuringRefetch",
      ARRIVAL,
      observed(observations, "watchedDuringRefetch"),
      expected.watchedDuringRefetch,
      "received data ended a running refetch, or did not reach a mounted component during it"
    );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  if (expected.watched !== undefined) {
    const verdict = differs(
      "watched",
      ARRIVAL,
      observed(observations, "watched"),
      expected.watched,
      "a mounted component did not update when newer server data arrived"
    );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  return (
    differs(
      "fetches",
      ARRIVAL,
      observed(observations, "fetches"),
      expected.fetches,
      "a component fetched data that is fresh, or did not fetch data that is stale or missing"
    ) ?? pass
  );
}

function streamOf(observations: readonly Observation[]): StreamView | undefined {
  const stream = observed(observations, "stream");

  return isStreamView(stream) ? stream : undefined;
}

function checkFlushes(_: Plan, observations: readonly Observation[], expected: Expected): Verdict {
  return (
    crashed(observations, FLUSHES) ??
    differs(
      "stream",
      FLUSHES,
      streamOf(observations)?.offsets,
      expected.stream.offsets,
      "a script sits elsewhere than the first place before the HTML that shows its data"
    ) ??
    differs(
      "pushes",
      FLUSHES,
      observed(observations, "pushes"),
      expected.pushes,
      "the scripts carry other data than the HTML after each of them owes"
    ) ??
    pass
  );
}

function isPushedItem(value: unknown): value is PushedItem {
  return (
    isObject(value) &&
    "key" in value &&
    typeof value.key === "string" &&
    "at" in value &&
    isNumber(value.at)
  );
}

function samePushed(a: PushedItem, b: PushedItem): boolean {
  return a.key === b.key && a.at === b.at;
}

function checkFailures(_: Plan, observations: readonly Observation[], expected: Expected): Verdict {
  const crash = crashed(observations, FAILURES);

  if (crash !== undefined) {
    return crash;
  }

  const pushes = observed(observations, "pushes");

  if (!isList(pushes)) {
    return pass;
  }

  for (const [index, carried] of pushes.entries()) {
    const leaked = isList(carried)
      ? carried.filter((item): item is PushedItem => {
          return (
            isPushedItem(item) &&
            (expected.blocked.never.some((entry) => {
              return samePushed(item, entry);
            }) ||
              expected.blocked.after.some((entry) => {
                return index > entry.afterScript && samePushed(item, entry);
              }))
          );
        })
      : [];

    if (leaked.length > 0) {
      return violation(
        "pushes",
        "a script carries data the server failed to refetch or invalidated",
        FAILURES,
        { actual: leaked, expected: [] }
      );
    }
  }

  return pass;
}

function checkHtml(_: Plan, observations: readonly Observation[], expected: Expected): Verdict {
  const stream = streamOf(observations);

  return (
    crashed(observations, HTML) ??
    differs("stream", HTML, stream?.ended, expected.stream.ended, "the stream did not end") ??
    differs(
      "stream",
      HTML,
      stream?.text,
      expected.stream.text,
      "the HTML changed beyond the injected scripts"
    ) ??
    differs(
      "stream",
      HTML,
      stream?.mode,
      expected.stream.mode,
      "the injected scripts changed the document's parse mode"
    ) ??
    differs(
      "stream",
      HTML,
      stream?.tree,
      expected.stream.tree,
      "the injected scripts changed the parsed DOM tree"
    ) ??
    differs("stream", HTML, stream?.nonces, expected.stream.nonces, "a script lacks the nonce") ??
    differs(
      "stream",
      HTML,
      stream?.emptyChunks,
      expected.stream.emptyChunks,
      "the output carries an empty chunk"
    ) ??
    differs("stream", HTML, stream?.timers, expected.stream.timers, "a timer is left") ??
    pass
  );
}

const STATES = [
  "proto key",
  "negative zero",
  "script end tag in data",
  "html comment opener in data",
  "server newer than the browser",
  "browser newer than the server",
  "received after a failed fetch",
  "received twice before a read",
  "received data dropped unread",
  "replacing a cached entry resets its gcTime",
  "a cached entry expires at its definition's gcTime",
  "sent again",
  "fetched after the last chunk",
  "failed on the server",
  "held back on the server",
  "a script place with only blocked entries",
  "received between scripts",
  "fresh 1ms before staleTime",
  "stale at exact staleTime",
  "stale at mount",
  "a page that is not a document",
  "a shell cut before </head>",
  "a shell with no place for a script",
  "a shell that ends with the response",
  "a chunk with no place for a script",
  "a chunk that starts inside a tag",
  "a shell of more than one chunk",
  "a chunk after the shell",
  "data comes between two chunks of one macrotask",
  "a nonce",
  "a cancelled response",
  "a response cancelled before its shell is written",
  "serialize throws",
  "serialize throws in the shell",
  "serialize throws at stream end",
  "same time on both sides",
  "sent again with the same time",
  "equal data of the same time is not sent again",
  "an arrival with the time of the one before",
  "held back before it was sent",
  "an older arrival after a newer one",
  "an invalidate reaches unread data",
  "a set over the definition reaches unread data",
  "a set on one entry beside unread data",
  "an arrival after an invalidate",
  "a remove on one entry beside unread data",
  "clear() drops unread data",
  "data arrives again after a write dropped it",
  "data a write read is collected",
  "mounted component sees received data",
  "failed prior expires before arrival",
  "clear() drops a browser prior before arrival",
  "received data held during an Action",
  "received data arrives during a refetch",
  "removed while observed on the server",
  "a cached entry receives equal server data again",
] as const;

function literal(text: (typeof LITERALS)[number]): JsonTree {
  return { kind: "literal", text };
}

const none: BrowserPrior = { kind: "none", at: 0 };
const noWrite: BrowserWrite = { kind: "none", id: 0, before: 0 };
const one = literal("1");

function macrotaskAfterOnly(...chunks: readonly number[]): boolean[] {
  return Array.from({ length: MAX_CHUNKS }, (_, index) => {
    return chunks.includes(index);
  });
}

function macrotaskAfterAllBut(...chunks: readonly number[]): boolean[] {
  return Array.from({ length: MAX_CHUNKS }, (_, index) => {
    return !chunks.includes(index);
  });
}

function fetchOf(id: number, before: number, response: JsonTree = one): ServerEvent {
  return { id, before, kind: "fetch", response, gap: 1 };
}

// A plain base: a document in whole flushes, a macrotask after each chunk, nothing in the browser.
function plain(history: History, changes: Partial<History>): History {
  return {
    ...history,
    document: true,
    shellSplit: 0,
    flushSplits: [
      [0, 0],
      [0, 0],
      [0, 0],
    ],
    flushes: 2,
    macrotaskAfter: macrotaskAfterAllBut(),
    ending: "close",
    nonce: "none",
    serialize: "default",
    priors: [none, none, none],
    receiveBefore: 0,
    write: noWrite,
    scriptGap: 0,
    readAfter: 0,
    mountAfter: 1000,
    definitionGcTime: "absent",
    watch: "none",
    watchDuringAction: false,
    watchRefetch: false,
    ...changes,
  };
}

const constructed = [
  {
    name: "a __proto__ key at two depths",
    enters: ["proto key"],
    build: (history: History): History => {
      return plain(history, {
        events: [
          fetchOf(0, 0, {
            kind: "object",
            members: [
              { key: "__proto__", value: one },
              {
                key: "a",
                value: {
                  kind: "object",
                  members: [
                    {
                      key: "__proto__",
                      value: { kind: "object", members: [{ key: "b", value: one }] },
                    },
                  ],
                },
              },
            ],
          }),
        ],
      });
    },
  },
  {
    name: "-0 in an array",
    enters: ["negative zero"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(1, 0, { kind: "array", items: [literal("-0"), one] })],
      });
    },
  },
  {
    name: "the browser's data is older",
    enters: ["server newer than the browser"],
    build: (history: History): History => {
      return plain(history, {
        events: [{ ...fetchOf(1, 0, literal('"a"')), gap: 2000 }],
        priors: [none, { kind: "data", at: 0 }, none],
      });
    },
  },
  {
    name: "server data that is newer than the browser's arrives during the browser's refetch",
    enters: ["received data arrives during a refetch"],
    build: (history: History): History => {
      return plain(history, {
        events: [{ ...fetchOf(1, 0, literal('"a"')), gap: 2000 }],
        priors: [none, { kind: "data", at: 0 }, none],
        watch: 1,
        watchDuringAction: true,
        watchRefetch: true,
      });
    },
  },
  {
    name: "the browser's data is newer",
    enters: ["browser newer than the server"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(2, 0, literal('"a"'))],
        priors: [none, none, { kind: "data", at: 6000 }],
      });
    },
  },
  {
    name: "data arrives after a failed fetch and an invalidate",
    enters: ["received after a failed fetch"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0)],
        priors: [{ kind: "failed", at: 0 }, none, none],
      });
    },
  },
  {
    name: "one entry arrives twice, 45 seconds apart, and is read 90 seconds after the first",
    enters: ["received twice before a read", "sent again"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), fetchOf(0, 1, literal('"a"'))],
        scriptGap: 45_000,
        readAfter: 89_999,
      });
    },
  },
  {
    name: "received data nobody reads for gcTime",
    enters: ["received data dropped unread"],
    build: (history: History): History => {
      return plain(history, { events: [fetchOf(1, 0)], readAfter: 90_000 });
    },
  },
  {
    name: "a fetch after the last chunk",
    enters: ["fetched after the last chunk"],
    build: (history: History): History => {
      return plain(history, { flushes: 1, events: [fetchOf(2, 2)] });
    },
  },
  {
    name: "a fetch that fails on the server, and a refetch that fails after data was sent",
    enters: ["failed on the server", "held back on the server"],
    build: (history: History): History => {
      return plain(history, {
        events: [
          { ...fetchOf(0, 0), kind: "fail" },
          fetchOf(1, 0),
          { ...fetchOf(1, 1), kind: "fail" },
          { ...fetchOf(2, 1), kind: "fetch" },
          { ...fetchOf(2, 2), kind: "invalidate" },
        ],
        flushes: 2,
      });
    },
  },
  {
    name: "receiveQueryData between two scripts",
    enters: ["received between scripts"],
    build: (history: History): History => {
      return plain(history, { events: [fetchOf(0, 0), fetchOf(1, 1)], receiveBefore: 1 });
    },
  },
  {
    name: "a mount 1ms before staleTime",
    enters: ["fresh 1ms before staleTime"],
    build: (history: History): History => {
      return plain(history, { events: [{ ...fetchOf(0, 0), gap: 2000 }], mountAfter: 54_999 });
    },
  },
  {
    name: "a mount a staleTime after the data",
    enters: ["stale at mount", "stale at exact staleTime"],
    build: (history: History): History => {
      return plain(history, { events: [{ ...fetchOf(0, 0), gap: 2000 }], mountAfter: 55_000 });
    },
  },
  {
    name: "a mount a staleTime after the data that replaced the browser's older data",
    enters: ["server newer than the browser", "stale at mount", "stale at exact staleTime"],
    build: (history: History): History => {
      return plain(history, {
        events: [{ ...fetchOf(0, 0), gap: 2000 }],
        priors: [{ kind: "data", at: 0 }, none, none],
        mountAfter: 55_000,
      });
    },
  },
  {
    name: "a page that is not a document",
    enters: ["a page that is not a document"],
    build: (history: History): History => {
      return plain(history, { document: false, events: [fetchOf(0, 0), fetchOf(1, 1)] });
    },
  },
  {
    name: "a macrotask inside the shell",
    enters: ["a shell cut before </head>"],
    build: (history: History): History => {
      return plain(history, { shellSplit: 30, events: [fetchOf(0, 0), fetchOf(1, 1)] });
    },
  },
  {
    name: "no macrotask at all",
    enters: ["a shell that ends with the response", "a shell of more than one chunk"],
    build: (history: History): History => {
      return plain(history, {
        macrotaskAfter: macrotaskAfterOnly(),
        events: [fetchOf(0, 0), fetchOf(1, 2), fetchOf(2, 3)],
      });
    },
  },
  {
    name: "a flush cut inside its first tag",
    enters: [
      "a chunk with no place for a script",
      "a chunk that starts inside a tag",
      "data comes between two chunks of one macrotask",
    ],
    build: (history: History): History => {
      return plain(history, {
        flushSplits: [
          ["<p ".length, "<p cla".length],
          [0, 0],
          [0, 0],
        ],
        macrotaskAfter: macrotaskAfterAllBut(2),
        events: [fetchOf(0, 0), fetchOf(1, 2), fetchOf(2, 3)],
      });
    },
  },
  {
    name: "a macrotask after each chunk",
    enters: ["a chunk after the shell"],
    build: (history: History): History => {
      return plain(history, { events: [fetchOf(0, 1), fetchOf(1, 2)] });
    },
  },
  {
    name: "two flushes in one macrotask, each with its own data",
    enters: ["data comes between two chunks of one macrotask"],
    build: (history: History): History => {
      return plain(history, {
        flushes: 3,
        macrotaskAfter: macrotaskAfterAllBut(1, 2),
        events: [fetchOf(0, 1), fetchOf(1, 2)],
      });
    },
  },
  {
    name: "a response cancelled before a macrotask",
    enters: ["a response cancelled before its shell is written"],
    build: (history: History): History => {
      return plain(history, {
        macrotaskAfter: macrotaskAfterOnly(),
        ending: "cancel",
        events: [fetchOf(0, 0)],
      });
    },
  },
  {
    name: "a nonce with a quote, an ampersand, and an entity",
    enters: ["a nonce"],
    build: (history: History): History => {
      return plain(history, { nonce: 'a"&amp;b', events: [fetchOf(0, 0), fetchOf(1, 1)] });
    },
  },
  {
    name: "serialize throws in a later flush",
    enters: ["serialize throws"],
    build: (history: History): History => {
      return plain(history, { serialize: "throws", events: [fetchOf(0, 1)] });
    },
  },
  {
    name: "the browser's data and the server's data have the same time",
    enters: ["same time on both sides"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(1, 0, literal('"a"'))],
        priors: [none, { kind: "data", at: 1 }, none],
      });
    },
  },
  {
    name: "one entry is fetched twice in one millisecond, in two flushes",
    enters: ["sent again with the same time", "an arrival with the time of the one before"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), { ...fetchOf(0, 1, literal('"a"')), gap: 0 }],
      });
    },
  },
  {
    name: "one entry is removed and fetched again with equal data in one millisecond",
    enters: ["equal data of the same time is not sent again"],
    build: (history: History): History => {
      const response: JsonTree = { kind: "array", items: [one] };

      return plain(history, {
        events: [
          fetchOf(0, 0, response),
          { ...fetchOf(0, 1), kind: "remove", gap: 0 },
          { ...fetchOf(0, 1, response), gap: 0 },
        ],
      });
    },
  },
  {
    name: "the server invalidates one entry and fails to refetch another before the shell goes out",
    enters: ["held back before it was sent"],
    build: (history: History): History => {
      return plain(history, {
        events: [
          fetchOf(0, 0),
          { ...fetchOf(0, 0), kind: "invalidate" },
          fetchOf(1, 0),
          { ...fetchOf(1, 0), kind: "fail" },
          fetchOf(2, 0),
        ],
      });
    },
  },
  {
    name: "the server removes an observed entry before the shell goes out",
    enters: ["held back before it was sent", "removed while observed on the server"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), { ...fetchOf(0, 0), kind: "remove" }, fetchOf(1, 0)],
      });
    },
  },
  {
    name: "the server's clock goes back between two fetches of one entry",
    enters: ["an older arrival after a newer one"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), { ...fetchOf(0, 1, literal('"a"')), gap: -5000 }],
      });
    },
  },
  {
    name: "an invalidate of an entry nobody holds, after the scripts",
    enters: ["an invalidate reaches unread data"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), fetchOf(1, 1)],
        write: { kind: "invalidate entry", id: 2, before: 4 },
      });
    },
  },
  {
    name: "a set over the definition after the scripts, with the browser's own data for one entry",
    enters: ["a set over the definition reaches unread data"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0)],
        priors: [none, { kind: "data", at: 0 }, none],
        write: { kind: "set definition", id: 0, before: 4 },
      });
    },
  },
  {
    name: "a set on one received entry after the scripts",
    enters: ["a set on one entry beside unread data"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), fetchOf(1, 1)],
        write: { kind: "set entry", id: 0, before: 4 },
      });
    },
  },
  {
    name: "an invalidate between two arrivals of one entry",
    enters: ["an arrival after an invalidate"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), fetchOf(0, 1, literal('"a"'))],
        write: { kind: "invalidate all", id: 0, before: 1 },
      });
    },
  },
  {
    name: "a remove of one received entry after the scripts, beside another",
    enters: ["a remove on one entry beside unread data"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), fetchOf(1, 1)],
        write: { kind: "remove entry", id: 0, before: 4 },
      });
    },
  },
  {
    name: "a remove between two arrivals of one entry, read 90 seconds after the first",
    enters: ["data arrives again after a write dropped it"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), fetchOf(0, 1, literal('"a"'))],
        write: { kind: "remove entry", id: 0, before: 1 },
        scriptGap: 45_000,
        readAfter: 89_999,
      });
    },
  },
  {
    name: "clear() after the scripts",
    enters: ["clear() drops unread data"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), fetchOf(1, 1)],
        priors: [none, none, { kind: "data", at: 0 }],
        write: { kind: "clear", id: 0, before: 4 },
      });
    },
  },
  {
    name: "clear() between two arrivals of one entry, read 90 seconds after the first",
    enters: ["clear() drops unread data", "data arrives again after a write dropped it"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), fetchOf(0, 1, literal('"a"'))],
        write: { kind: "clear", id: 0, before: 1 },
        scriptGap: 45_000,
        readAfter: 89_999,
      });
    },
  },
  {
    name: "an invalidate of one received entry after the scripts, beside another",
    enters: ["an invalidate reaches unread data"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0), fetchOf(1, 1)],
        write: { kind: "invalidate entry", id: 0, before: 4 },
      });
    },
  },
  {
    name: "an invalidate reads a received entry, which nobody reads for gcTime after",
    enters: ["data a write read is collected"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0)],
        write: { kind: "invalidate entry", id: 0, before: 4 },
        readAfter: 90_000,
      });
    },
  },
  {
    name: "the reader cancels after the last chunk",
    enters: ["a cancelled response"],
    build: (history: History): History => {
      return plain(history, {
        ending: "cancel",
        macrotaskAfter: macrotaskAfterOnly(0, 1),
        events: [fetchOf(0, 0), fetchOf(1, 2)],
      });
    },
  },
  {
    name: "newer server data updates a mounted component",
    enters: ["mounted component sees received data"],
    build: (history: History): History => {
      return plain(history, {
        events: [{ ...fetchOf(1, 0, literal('"a"')), gap: 2000 }],
        priors: [none, { kind: "data", at: 0 }, none],
        watch: 1,
      });
    },
  },
  {
    name: "equal server data arrives again for an entry a mounted component shows",
    enters: [
      "mounted component sees received data",
      "a cached entry receives equal server data again",
    ],
    build: (history: History): History => {
      return plain(history, {
        events: [{ ...fetchOf(1, 0, literal('"a"')), gap: 2000 }, fetchOf(1, 1, literal('"a"'))],
        priors: [none, { kind: "data", at: 0 }, none],
        watch: 1,
      });
    },
  },
  {
    name: "a failed prior expires before arrival, so received data keeps the client's gcTime",
    enters: ["failed prior expires before arrival"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0, literal('"a"'))],
        priors: [{ kind: "failed", at: 0 }, none, none],
        definitionGcTime: SHORT_GC_TIME,
        readAfter: 89_999,
      });
    },
  },
  {
    name: "clear() drops a browser prior before arrival, so received data keeps the client's gcTime",
    enters: ["clear() drops a browser prior before arrival"],
    build: (history: History): History => {
      return plain(history, {
        events: [fetchOf(0, 0, literal('"a"'))],
        priors: [{ kind: "data", at: 6000 }, none, none],
        write: { kind: "clear", id: 0, before: 0 },
        definitionGcTime: SHORT_GC_TIME,
        readAfter: 89_999,
      });
    },
  },
  {
    name: "newer server data waits for a running Action before updating a mounted component",
    enters: ["mounted component sees received data", "received data held during an Action"],
    build: (history: History): History => {
      return plain(history, {
        events: [{ ...fetchOf(1, 0, literal('"a"')), gap: 2000 }],
        priors: [none, { kind: "data", at: 0 }, none],
        receiveBefore: 0,
        write: { kind: "remove entry", id: 1, before: 0 },
        watch: 1,
        watchDuringAction: true,
      });
    },
  },
  {
    name: "strings with </script> and <!--<script>",
    enters: ["script end tag in data", "html comment opener in data"],
    build: (history: History): History => {
      return plain(history, {
        events: [
          fetchOf(0, 0, literal('"</script><script>x</script>"')),
          fetchOf(1, 1, literal('"<!--<script>"')),
        ],
      });
    },
  },
  {
    name: "a flush whose only entry was invalidated before the flush",
    enters: ["a script place with only blocked entries"],
    build: (history: History): History => {
      return plain(history, { events: [fetchOf(0, 0), { ...fetchOf(0, 0), kind: "invalidate" }] });
    },
  },
  {
    name: "serialize throws in the shell",
    enters: ["serialize throws", "serialize throws in the shell"],
    build: (history: History): History => {
      return plain(history, { serialize: "throws", events: [fetchOf(0, 0)] });
    },
  },
  {
    name: "serialize throws when the stream closes without a macrotask",
    enters: ["serialize throws", "serialize throws at stream end"],
    build: (history: History): History => {
      return plain(history, {
        serialize: "throws",
        macrotaskAfter: macrotaskAfterOnly(),
        events: [fetchOf(0, 0)],
      });
    },
  },
  {
    name: "replacing a cached entry resets its gcTime from arrival",
    enters: ["replacing a cached entry resets its gcTime"],
    build: (history: History): History => {
      return plain(history, {
        events: [{ ...fetchOf(0, 0, literal('"a"')), gap: 2000 }],
        priors: [{ kind: "data", at: 1000 }, none, none],
        definitionGcTime: SHORT_GC_TIME,
        readAfter: 6999,
      });
    },
  },
  {
    name: "a cached entry expires at its definition's gcTime",
    enters: ["a cached entry expires at its definition's gcTime"],
    build: (history: History): History => {
      return plain(history, {
        events: [{ ...fetchOf(0, 0, literal('"a"')), gap: 2000 }],
        priors: [{ kind: "data", at: 1000 }, none, none],
        definitionGcTime: SHORT_GC_TIME,
        readAfter: 7000,
      });
    },
  },
  {
    name: "a shell cut before any tag closes",
    enters: ["a shell with no place for a script"],
    build: (history: History): History => {
      return plain(history, { shellSplit: 9, events: [fetchOf(0, 0)] });
    },
  },
] as const;

function historiesFor() {
  return {
    arbitrary: histories,
    states: STATES,
    runs: 30,
    bases: 2,
    fixedSeeds: [20_261_210],
    constructed,
  };
}

function replaceAt(
  trace: readonly Observation[],
  checkpoint: string,
  change: (value: unknown) => unknown
): readonly Observation[] {
  return trace.map((observation) => {
    return observation.checkpoint === checkpoint
      ? { ...observation, value: change(observation.value) }
      : observation;
  });
}

function replaceCache(
  trace: readonly Observation[],
  id: number,
  recorded: Recorded
): readonly Observation[] {
  return replaceAt(trace, "cache", (value) => {
    return isList(value)
      ? value.map((item, index) => {
          return index === id ? recorded : item;
        })
      : value;
  });
}

function withStream<K extends keyof StreamView>(value: unknown, key: K, field: StreamView[K]) {
  return isStreamView(value) ? { ...value, [key]: field } : value;
}

oracleProperty({
  id: "ssr-transfer/round-trip",
  law: {
    statement:
      "For every JSON text that the server's fn parsed and whose data reaches the browser's cache, the cache holds a value equal to JSON.parse of that text with every -0 as 0: the same own keys, a __proto__ key included, the same plain prototypes, and the same numbers.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-05: the server writes values with JSON.stringify and the browser reads them with JSON.parse. In an object literal, a __proto__ key would set the prototype. Decision by nkfr26 (GitHub nkfr26), 2026-12-10: -0 arrives as 0, as JSON.stringify writes it; an app that needs -0 passes serialize.",
    limits:
      "JSON values only: Date, Map, Set, and class instances need custom non-throwing serialize, which is not exercised. Reads use get(entry), not get(definition), and freezeInDevelopment / replaceEqualDeep reference preservation are not asserted here. Up to three entries and six server events per history.",
  },
  histories: historiesFor(),
  resolve: planOf,
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: async (plan, observe) => {
    await drive(plan, observe, false);
  },
  check: checkRoundTrip,
  calibrations: [
    {
      name: "a received value loses a key",
      law: ROUND_TRIP,
      history: { constructed: "-0 in an array" },
      corrupt: (trace) => {
        return replaceCache(trace, 1, { array: [0] });
      },
    },
    {
      name: "a received -0 stays -0 where the decision owes 0",
      law: ROUND_TRIP,
      history: { constructed: "-0 in an array" },
      corrupt: (trace) => {
        return replaceCache(trace, 1, { array: [-0, 1] });
      },
    },
  ],
  owns: [
    "src/core/transfer.ts#injectQueryData",
    "src/core/transfer.ts#receiveQueryData",
    "src/core/hydration.ts#hydrate",
    "src/core/hydration.ts#dehydrate",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "ssr-transfer/arrival-and-holding",
  law: {
    statement:
      "For every entry, received data replaces what the browser's cache holds unless the cache holds data from a later time, and updates any mounted component showing that entry once no Action runs; data that nobody reads is gone the client's gcTime after it arrived, while an entry already in the cache uses its definition's gcTime; a remove of the entry, or clear(), drops it, read or not, until data for it arrives again; every invalidate, and every set over a definition, invalidates all received data that nobody has read yet, whatever its scope, until received data replaces it; and a component that mounts fetches exactly when the data it finds is staleTime old or more or invalidated, or there is none, whatever happened to the entry before the data arrived.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-29: received data does not end a fetch that runs in the browser, except one of a next page, as query-client/one-fetch says, because that fetch can have started after a change that the received data misses. Decision by nkfr26 (GitHub nkfr26), 2026-12-14: the data with the later time stays. The browser knows an entry that nobody has read only by its key, so every invalidate marks it as stale. This can cause an extra fetch but never shows old data. The cache drops it after the client's gcTime. Decision by nkfr26 (GitHub nkfr26), 2026-12-10: received data clears an earlier invalidate as set does, as TanStack Query's hydrate replaces the whole state. Decision by nkfr26 (GitHub nkfr26), 2026-12-27: when the times are equal, the data that arrives last stays, because two writes on the server can have the same millisecond.",
    limits:
      "One clock: the data's time is the server's clock, compared with the browser's as it is, so a server clock that goes back makes data fetched later look older, and the browser keeps the data it already has. Only finite gcTime is exercised (gcTime: Infinity is not). Mounts happen at least 1 second after the last arrival, so the 1-second rule for failures does not apply. Reads use get(entry), not get(definition). The browser's own data comes from set, from a failed fetch and invalidate, and from one write among the scripts; that write is an invalidate of every entry or of one, or a set with an updater over the definition or one entry, a remove of one entry, or clear(), never a set with a direct value. A mounted watch component is enabled only on an entry with a browser prior and no conflicting write except remove entry during a running Action (which starts a refetch while pinned). A refetch that runs as data arrives always succeeds, after the last script.",
  },
  histories: historiesFor(),
  resolve: planOf,
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: async (plan, observe) => {
    await drive(plan, observe, true);
  },
  check: checkArrival,
  calibrations: [
    {
      name: "older server data replaces newer browser data",
      law: ARRIVAL,
      history: { constructed: "the browser's data is newer" },
      corrupt: (trace) => {
        return replaceCache(trace, 2, "a");
      },
    },
    {
      name: "the browser keeps its own data when server data of the same time arrives",
      law: ARRIVAL,
      history: { constructed: "the browser's data and the server's data have the same time" },
      corrupt: (trace) => {
        return replaceCache(trace, 1, { date: T0 + 1 });
      },
    },
    {
      name: "received data outlives gcTime",
      law: ARRIVAL,
      history: { constructed: "received data nobody reads for gcTime" },
      corrupt: (trace) => {
        return replaceCache(trace, 1, 1);
      },
    },
    {
      name: "a component does not refetch stale data",
      law: ARRIVAL,
      history: { constructed: "a mount a staleTime after the data" },
      corrupt: (trace) => {
        return replaceAt(trace, "fetches", () => {
          return [0, 1, 1];
        });
      },
    },
    {
      name: "an invalidate leaves received data that nobody read fresh",
      law: ARRIVAL,
      history: { constructed: "an invalidate of an entry nobody holds, after the scripts" },
      corrupt: (trace) => {
        return replaceAt(trace, "fetches", () => {
          return [0, 0, 1];
        });
      },
    },
    {
      name: "a mounted component keeps stale browser data when newer server data arrives",
      law: ARRIVAL,
      history: { constructed: "newer server data updates a mounted component" },
      corrupt: (trace) => {
        return replaceAt(trace, "watched", () => {
          return { data: { date: T0 }, isFetching: false };
        });
      },
    },
    {
      name: "received data ends a running refetch",
      law: ARRIVAL,
      history: {
        constructed:
          "server data that is newer than the browser's arrives during the browser's refetch",
      },
      corrupt: (trace) => {
        return replaceAt(trace, "watchedDuringRefetch", () => {
          return { data: "a", isFetching: false };
        });
      },
    },
    {
      name: "a mounted component shows received data before a running Action ends",
      law: ARRIVAL,
      history: {
        constructed:
          "newer server data waits for a running Action before updating a mounted component",
      },
      corrupt: (trace) => {
        return replaceAt(trace, "watchedDuringAction", () => {
          return { data: "a", isFetching: false };
        });
      },
    },
  ],
  owns: [
    "src/core/transfer.ts#injectQueryData",
    "src/core/transfer.ts#receiveQueryData",
    "src/core/hydration.ts#hydrate",
    "src/core/hydration.ts#dehydrate",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "ssr-transfer/flushes",
  law: {
    statement:
      "For every response, the data goes before the HTML that shows it: the shell's script sits before </head> for a document and at the start of a page that is not a document, every later chunk's script sits at the chunk's first place where a script may go, and each script carries the data that each entry holds when it is written, unless that same data was sent before; nothing is sent twice.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-05: data arrives before the HTML that reads it, because React hydrates each part as it arrives, and a component whose data is missing fetches it again. Decision by nkfr26 (GitHub nkfr26), 2026-12-29: the data goes before the HTML that shows it, also when React writes several flushes in one macrotask.",
    limits:
      "The HTML has no raw text, template, svg, or math; tests/core/html-position.oracle.test.ts checks those places.",
  },
  histories: historiesFor(),
  resolve: planOf,
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: async (plan, observe) => {
    await drive(plan, observe, false);
  },
  check: checkFlushes,
  calibrations: [
    {
      name: "data fetched again is not sent again",
      law: FLUSHES,
      history: { constructed: "a macrotask after each chunk" },
      corrupt: (trace) => {
        return replaceAt(trace, "pushes", (value) => {
          return isList(value) ? value.slice(0, 1) : value;
        });
      },
    },
    {
      name: "a second fetch in the same millisecond is not sent",
      law: FLUSHES,
      history: { constructed: "one entry is fetched twice in one millisecond, in two flushes" },
      corrupt: (trace) => {
        return replaceAt(trace, "pushes", (value) => {
          return isList(value) ? value.slice(0, 1) : value;
        });
      },
    },
    {
      name: "the data of a macrotask's second flush waits for the next macrotask",
      law: FLUSHES,
      history: { constructed: "two flushes in one macrotask, each with its own data" },
      corrupt: (trace) => {
        return replaceAt(trace, "pushes", (value) => {
          return isList(value) ? value.slice(0, 1) : value;
        });
      },
    },
    {
      name: "the shell's script goes after </head>",
      law: FLUSHES,
      history: { constructed: "a macrotask after each chunk" },
      corrupt: (trace) => {
        return replaceAt(trace, "stream", (value) => {
          return withStream(value, "offsets", []);
        });
      },
    },
  ],
  owns: [
    "src/core/transfer.ts#injectQueryData",
    "src/core/transfer.ts#receiveQueryData",
    "src/core/hydration.ts#hydrate",
    "src/core/hydration.ts#dehydrate",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "ssr-transfer/failures",
  law: {
    statement:
      "For every entry whose latest server fetch failed, or that the server invalidated or removed after its latest successful fetch, no script carries its data until a later fetch succeeds.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-07: a failure is not sent, because it would expose the server's error to the browser. The browser fetches the entry again. Decision by nkfr26 (GitHub nkfr26), 2026-12-10: data the server invalidated is not sent, so the browser fetches it, as it would refetch data that TanStack Query sends marked invalidated.",
    limits:
      "The server mounts an observer only around a remove event so the removed state is exercised; invalidates run without a mounted observer so they only mark the data.",
  },
  histories: historiesFor(),
  resolve: planOf,
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: async (plan, observe) => {
    await drive(plan, observe, false);
  },
  check: checkFailures,
  calibrations: [
    {
      name: "data that failed to refetch is sent",
      law: FAILURES,
      history: {
        constructed:
          "a fetch that fails on the server, and a refetch that fails after data was sent",
      },
      corrupt: (trace, plan) => {
        const leaked = plan.events.find((event) => {
          return event.id === 1 && event.kind === "fetch";
        });

        return replaceAt(trace, "pushes", (value) => {
          return isList(value)
            ? value.map((batch, index) => {
                return index === 1 && isList(batch)
                  ? [...batch, { key: keyOf(1), at: leaked?.at ?? 0 }]
                  : batch;
              })
            : value;
        });
      },
    },
    {
      name: "a blocked-only flush still emits a script",
      law: FAILURES,
      history: { constructed: "a flush whose only entry was invalidated before the flush" },
      corrupt: (trace, plan) => {
        const leaked = plan.events.find((event) => {
          return event.id === 0 && event.kind === "fetch";
        });

        return replaceAt(trace, "pushes", () => {
          return [[{ key: keyOf(0), at: leaked?.at ?? 0 }]];
        });
      },
    },
  ],
  owns: [
    "src/core/transfer.ts#injectQueryData",
    "src/core/transfer.ts#receiveQueryData",
    "src/core/hydration.ts#hydrate",
    "src/core/hydration.ts#dehydrate",
    "src/core/query-client.ts#createQueryClient",
  ],
});

oracleProperty({
  id: "ssr-transfer/html",
  law: {
    statement:
      "For every response, the output with the injected scripts removed equals the input byte for byte and parses via parse5 to the same DOM tree and parser mode, each script carries the nonce, no chunk of the output is empty, and the stream ends without an error, also when its reader cancels it, leaving no timer; when serialize throws, the response fails with that error and ends before the chunk that would have held the script.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-05: injectQueryData is a TransformStream over any framework's HTML and puts the nonce on each script. Decision by nkfr26 (GitHub nkfr26), 2026-12-10: serialize failures abort the response before the chunk that would have held the script, and the stream passes on only chunks with bytes, as React writes them.",
    limits:
      "A small document or fragment; arbitrary React HTML cut anywhere is in tests/core/ssr-transfer.test.tsx and tests/core/html-position.oracle.test.ts.",
  },
  histories: historiesFor(),
  resolve: planOf,
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: async (plan, observe) => {
    await drive(plan, observe, false);
  },
  check: checkHtml,
  calibrations: [
    {
      name: "a byte of the HTML changes",
      law: HTML,
      history: { constructed: "-0 in an array" },
      corrupt: (trace) => {
        return replaceAt(trace, "stream", (value) => {
          return withStream(value, "text", "<!DOCTYPE html>");
        });
      },
    },
    {
      name: "an injected script changes the parsed DOM tree",
      law: HTML,
      history: { constructed: "strings with </script> and <!--<script>" },
      corrupt: (trace) => {
        return replaceAt(trace, "stream", (value) => {
          return withStream(value, "tree", "");
        });
      },
    },
    {
      name: "a script lacks the nonce",
      law: HTML,
      history: { constructed: "a nonce with a quote, an ampersand, and an entity" },
      corrupt: (trace) => {
        return replaceAt(trace, "stream", (value) => {
          return withStream(value, "nonces", [null, null]);
        });
      },
    },
  ],
  owns: [
    "src/core/transfer.ts#injectQueryData",
    "src/core/transfer.ts#receiveQueryData",
    "src/core/hydration.ts#hydrate",
    "src/core/hydration.ts#dehydrate",
    "src/core/query-client.ts#createQueryClient",
  ],
});
