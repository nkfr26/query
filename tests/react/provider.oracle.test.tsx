// @vitest-environment happy-dom

/*
This oracle owns what `QueryProvider` gives the components under it and what it leaves on the page:
the client `useQueryClient()` returns on the server and in the browser, the focus and reconnect
listeners while it is mounted and after it unmounts, and the error outside any provider. It owns
`src/react/query-provider.tsx` and `src/core/focus.ts#mount`.

```tsx
<QueryProvider client={makeQueryClient}> // on the server → a new client from makeQueryClient per render
<QueryProvider client={makeQueryClient}> // in the browser → the one client it made for makeQueryClient
<QueryProvider client={client}>          // → client, as it is
root.unmount();                          // → no focus or reconnect listener stays on the page
useQueryClient();                        // outside a provider → throws "useQueryClient must be used inside a QueryProvider"
```

Why is a function not called once per page on the server? A server serves many users from one
process: a client made once and kept would mix their data, so each server render calls the
function again, while the browser, which shows one user, keeps the first client for as long as the
page runs, across renders, roots, and remounts.

Three parts decide each result. The provider's argument: a function or a client. The place: a
server render, with no `window`, or a browser root. The mount: while a provider is mounted in the
browser, its client listens for focus when `refetchOnWindowFocus` is on and for reconnect when
`refetchOnReconnect` is on, once per mounted provider.

The laws:

- Clients. For every sequence of server renders and browser roots, a provider given a function
  gives its components a new client from the function in each server render, and in the browser
  the client it made the first time it rendered with that function; a provider given a client gives
  that client (SPEC.md, "SSR": "関数を渡すと、ライブラリが作り分ける。サーバーではリクエストごとに
  関数を呼び、ブラウザでは関数ごとに1回だけ呼んで使い続ける").
- Listeners. For every sequence, the page holds, for each mounted browser provider, one focus
  listener on `document` (`visibilitychange`) when its client refetches on focus and one reconnect
  listener on `window` (`online`) when it refetches on reconnect, and nothing else: a provider that
  switches clients replaces its listeners, one that unmounts leaves no listener, and a server render
  adds none (decision, below; "フォーカスや再接続の監視は、モジュールを読み込んだ時点では始めない").
- Outside. For every component that calls `useQueryClient()` outside any provider, the render
  throws an `Error` with the message "useQueryClient must be used inside a QueryProvider" (decision,
  below).

How the oracle knows: the model numbers each client the first time a step shows it, and predicts
the client each step shows, how many times each function was called, and the listeners the page
holds after each step. The driver renders on the server with `renderToString` while `window` is
gone, mounts, re-renders (with the same or another client), and unmounts browser roots, and renders
a component outside any provider in an Error Boundary. It records the client each component got,
the calls of each function, the active `visibilitychange` listeners on `document` and `online`
listeners on `window` (tracking both `removeEventListener` and `AbortSignal`), and whether the
outside error is an `Error` with the promised message.

Limits: two functions and one client instance; refetching on focus and reconnect themselves belong
to the delivery oracle.

Decisions, by nkfr26 (GitHub nkfr26), 2026-12-12, made by the coding agent on nkfr26's delegation:
- a provider listens for focus and reconnect only while it is mounted, so a page or a test that
  unmounts it keeps no listener of a client it no longer shows.
- `useQueryClient()` outside a `QueryProvider` throws an `Error` with the message
  "useQueryClient must be used inside a QueryProvider".
*/

import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";
import { act, useLayoutEffect } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { ErrorBoundary } from "react-error-boundary";
import { vi } from "vite-plus/test";

import { QueryProvider, useQueryClient } from "../../src/index.ts";
import type { QueryClient } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";

// ---------------------------------------------------------------------------------------------
// Histories

type Source = "function a" | "function b" | "instance";

type Step =
  | { readonly kind: "server render"; readonly source: Source }
  | { readonly kind: "mount"; readonly slot: 0 | 1; readonly source: Source }
  | { readonly kind: "render again"; readonly slot: 0 | 1 }
  | { readonly kind: "switch client"; readonly slot: 0 | 1; readonly source: Source }
  | { readonly kind: "unmount"; readonly slot: 0 | 1 }
  | { readonly kind: "outside" };

interface Refetches {
  readonly focus: boolean;
  readonly reconnect: boolean;
}

interface History {
  readonly refetches: Readonly<Record<Source, Refetches>>;
  readonly steps: readonly Step[];
}

const SOURCES = ["function a", "function b", "instance"] as const;

const source: fc.Arbitrary<Source> = fc.constantFrom(...SOURCES);
const slot = fc.constantFrom<0 | 1>(0, 1);
const refetches = fc.record({ focus: fc.boolean(), reconnect: fc.boolean() });

const anyStep: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("server render" as const), source }),
  fc.record({ kind: fc.constant("mount" as const), slot, source }),
  fc.record({ kind: fc.constant("render again" as const), slot }),
  fc.record({ kind: fc.constant("switch client" as const), slot, source }),
  fc.record({ kind: fc.constant("unmount" as const), slot }),
  fc.record({ kind: fc.constant("outside" as const) })
);

const histories: fc.Arbitrary<History> = fc.record({
  refetches: fc.record({ "function a": refetches, "function b": refetches, instance: refetches }),
  steps: fc.array(anyStep, { maxLength: 8 }),
});

// ---------------------------------------------------------------------------------------------
// The model. Pure: it reads only the history.

const OUTSIDE_ERROR = "useQueryClient must be used inside a QueryProvider";

// What one step shows: the client a component got, by the number of its first appearance, or the
// error outside a provider; undefined when no component rendered.
type Shown =
  | { readonly client: number }
  | { readonly isError: boolean; readonly error: string }
  | undefined;

interface Expected {
  readonly steps: readonly {
    readonly shown: Shown;
    readonly calls: readonly [number, number];
    readonly listeners: {
      readonly focus: number;
      readonly reconnect: number;
      readonly stray: number;
    };
  }[];
  readonly reach: readonly string[];
}

function model(history: History): Expected {
  const reach = new Set<string>();
  let clients = 0;
  const calls: [number, number] = [0, 0];
  let instance: number | undefined;
  // The client each function made in the browser.
  const browserClients = new Map<Source, number>();

  const mounted: ({ readonly source: Source; readonly client: number } | undefined)[] = [
    undefined,
    undefined,
  ];

  const fresh = () => {
    clients += 1;

    return clients;
  };

  const call = (from: Source) => {
    calls[from === "function a" ? 0 : 1] += 1;

    return fresh();
  };

  const instanceClient = () => {
    instance ??= fresh();

    return instance;
  };

  const browserClient = (from: Source) => {
    if (from === "instance") {
      return instanceClient();
    }

    const made = browserClients.get(from);

    if (made !== undefined) {
      reach.add("a function's client again in the browser");

      return made;
    }

    const client = call(from);
    browserClients.set(from, client);

    return client;
  };

  const show = (current: Step): Shown => {
    switch (current.kind) {
      case "server render": {
        if (current.source !== "instance") {
          reach.add("a server render with a function");
        }

        return { client: current.source === "instance" ? instanceClient() : call(current.source) };
      }

      case "mount": {
        const client = browserClient(current.source);
        mounted[current.slot] = { source: current.source, client };

        return { client };
      }

      case "render again": {
        const shown = mounted[current.slot];

        return shown === undefined ? undefined : { client: shown.client };
      }

      case "switch client": {
        const shown = mounted[current.slot];

        if (shown === undefined) {
          return undefined;
        }

        const client = browserClient(current.source);

        if (client !== shown.client) {
          reach.add("a mounted provider switches clients");
        }

        mounted[current.slot] = { source: current.source, client };

        return { client };
      }

      case "unmount": {
        if (mounted[current.slot] !== undefined) {
          reach.add("a provider unmounts");
        }

        mounted[current.slot] = undefined;

        return undefined;
      }

      case "outside": {
        reach.add("a component outside any provider");

        return { isError: true, error: OUTSIDE_ERROR };
      }

      default: {
        return undefined;
      }
    }
  };

  const steps = history.steps.map((current) => {
    const shown = show(current);
    let focus = 0;
    let reconnect = 0;

    for (const provider of mounted) {
      if (provider !== undefined) {
        const settings = history.refetches[provider.source];

        if (settings.focus) {
          focus += 1;
        } else {
          reach.add("a mounted provider with focus refetch off");
        }

        if (settings.reconnect) {
          reconnect += 1;
        } else {
          reach.add("a mounted provider with reconnect refetch off");
        }
      }
    }

    if (
      mounted.every((provider) => {
        return provider !== undefined;
      })
    ) {
      reach.add("two providers mounted");
    }

    return {
      shown,
      calls: [calls[0], calls[1]] as const,
      listeners: { focus, reconnect, stray: 0 },
    };
  });

  return { steps, reach: [...reach] };
}

// ---------------------------------------------------------------------------------------------
// The driver

// React warns about act() in an environment that does not declare itself a test environment.
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

interface Recorder {
  readonly client: (client: QueryClient) => void;
  readonly error: (error: unknown) => void;
}

// A server render has no effects, so this one records during render; each server render mounts it
// anew.
function ServerProbe({ recorder }: { readonly recorder: Recorder }): ReactNode {
  recorder.client(useQueryClient());

  return null;
}

function BrowserProbe({ recorder }: { readonly recorder: Recorder }): ReactNode {
  const client = useQueryClient();

  useLayoutEffect(() => {
    recorder.client(client);
  });

  return null;
}

function Failed({
  error,
  recorder,
}: {
  readonly error: unknown;
  readonly recorder: Recorder;
}): ReactNode {
  useLayoutEffect(() => {
    recorder.error(error);
  });

  return null;
}

type ListenerTarget = "document" | "window";

interface Listener {
  readonly target: ListenerTarget;
  readonly type: string;
  readonly callback: EventListenerOrEventListenerObject;
  readonly capture: boolean;
  readonly signal: AbortSignal | undefined;
  removed: boolean;
}

function isOptions(
  options: boolean | AddEventListenerOptions | EventListenerOptions | undefined
): options is AddEventListenerOptions {
  return typeof options === "object";
}

function captureOf(
  options: boolean | AddEventListenerOptions | EventListenerOptions | undefined
): boolean {
  if (options === true || options === false) {
    return options;
  }

  return options?.capture ?? false;
}

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const listeners: Listener[] = [];

  const recordAdd = (
    target: ListenerTarget,
    type: string,
    callback: EventListenerOrEventListenerObject,
    options: boolean | AddEventListenerOptions | undefined
  ) => {
    if (type === "visibilitychange" || type === "online") {
      listeners.push({
        target,
        type,
        callback,
        capture: captureOf(options),
        signal: isOptions(options) ? options.signal : undefined,
        removed: false,
      });
    }
  };

  const recordRemove = (
    target: ListenerTarget,
    type: string,
    callback: EventListenerOrEventListenerObject,
    options: boolean | EventListenerOptions | undefined
  ) => {
    if (type !== "visibilitychange" && type !== "online") {
      return;
    }

    const capture = captureOf(options);

    for (const entry of listeners) {
      if (
        !entry.removed &&
        entry.target === target &&
        entry.type === type &&
        entry.callback === callback &&
        entry.capture === capture
      ) {
        entry.removed = true;
      }
    }
  };

  const onDocument = document.addEventListener.bind(document);
  const offDocument = document.removeEventListener.bind(document);
  const onWindow = window.addEventListener.bind(window);
  const offWindow = window.removeEventListener.bind(window);

  const documentAddSpy = vi
    .spyOn(document, "addEventListener")
    .mockImplementation((type, listener, options) => {
      recordAdd("document", type, listener, options);
      onDocument(type, listener, options);
    });

  const documentRemoveSpy = vi
    .spyOn(document, "removeEventListener")
    .mockImplementation((type, listener, options) => {
      recordRemove("document", type, listener, options);
      offDocument(type, listener, options);
    });

  const windowAddSpy = vi
    .spyOn(window, "addEventListener")
    .mockImplementation((type, listener, options) => {
      recordAdd("window", type, listener, options);
      onWindow(type, listener, options);
    });

  const windowRemoveSpy = vi
    .spyOn(window, "removeEventListener")
    .mockImplementation((type, listener, options) => {
      recordRemove("window", type, listener, options);
      offWindow(type, listener, options);
    });

  const calls = [0, 0];
  const identities = new Map<QueryClient, number>();
  let shown: Shown;

  const recorder: Recorder = {
    client: (client) => {
      if (!identities.has(client)) {
        identities.set(client, identities.size + 1);
      }

      shown = { client: identities.get(client) ?? 0 };
    },
    error: (error) => {
      shown = {
        isError: error instanceof Error,
        error: error instanceof Error ? error.message : String(error),
      };
    },
  };

  const optionsOf = (from: Source) => {
    return {
      queries: {
        refetchOnWindowFocus: history.refetches[from].focus,
        refetchOnReconnect: history.refetches[from].reconnect,
      },
    };
  };

  const makers = {
    "function a": () => {
      calls[0] = (calls[0] ?? 0) + 1;

      return createTestClient(optionsOf("function a"));
    },
    "function b": () => {
      calls[1] = (calls[1] ?? 0) + 1;

      return createTestClient(optionsOf("function b"));
    },
  };

  const instance = createTestClient(optionsOf("instance"));

  const clientFor = (from: Source) => {
    return from === "instance" ? instance : makers[from];
  };

  const roots: (Root | undefined)[] = [undefined, undefined];
  // Roots that rendered outside any provider: they hold no provider, so they stay until the end.
  const outsideRoots: Root[] = [];
  const sources: (Source | undefined)[] = [undefined, undefined];
  const containers: HTMLElement[] = [];

  const tree = (from: Source) => {
    return (
      <QueryProvider client={clientFor(from)}>
        <BrowserProbe recorder={recorder} />
      </QueryProvider>
    );
  };

  const unmount = (at: 0 | 1) => {
    roots[at]?.unmount();
    roots[at] = undefined;
    sources[at] = undefined;
  };

  const run = (current: Step) => {
    switch (current.kind) {
      case "server render": {
        vi.stubGlobal("window", undefined);

        try {
          renderToString(
            <QueryProvider client={clientFor(current.source)}>
              <ServerProbe recorder={recorder} />
            </QueryProvider>
          );
        } finally {
          vi.unstubAllGlobals();
        }

        break;
      }

      case "mount": {
        unmount(current.slot);
        const container = document.createElement("div");
        document.body.append(container);
        containers.push(container);
        const root = createRoot(container);
        roots[current.slot] = root;
        sources[current.slot] = current.source;
        root.render(tree(current.source));
        break;
      }

      case "render again": {
        const from = sources[current.slot];

        if (from !== undefined) {
          roots[current.slot]?.render(tree(from));
        }

        break;
      }

      case "switch client": {
        if (sources[current.slot] !== undefined) {
          sources[current.slot] = current.source;
          roots[current.slot]?.render(tree(current.source));
        }

        break;
      }

      case "unmount": {
        unmount(current.slot);
        break;
      }

      case "outside": {
        const container = document.createElement("div");
        document.body.append(container);
        containers.push(container);

        const root = createRoot(container, {
          onCaughtError: () => {
            // The Error Boundary shows it.
          },
        });

        root.render(
          <ErrorBoundary
            fallbackRender={({ error }) => {
              return <Failed error={error} recorder={recorder} />;
            }}
          >
            <BrowserProbe recorder={recorder} />
          </ErrorBoundary>
        );
        outsideRoots.push(root);
        break;
      }

      default: {
        break;
      }
    }
  };

  try {
    await inOrder(history.steps.values(), async (current) => {
      shown = undefined;

      await act(async () => {
        run(current);
        await Promise.resolve();
      });

      const held = listeners.filter((listener) => {
        return !listener.removed && listener.signal?.aborted !== true;
      });

      const focus = held.filter((listener) => {
        return listener.target === "document" && listener.type === "visibilitychange";
      }).length;

      const reconnect = held.filter((listener) => {
        return listener.target === "window" && listener.type === "online";
      }).length;

      observe("step", {
        shown,
        calls: [...calls],
        listeners: { focus, reconnect, stray: held.length - focus - reconnect },
      });
    });
  } catch (error) {
    observe("crash", String(error));
  } finally {
    act(() => {
      unmount(0);
      unmount(1);

      for (const root of outsideRoots) {
        root.unmount();
      }
    });

    for (const container of containers) {
      container.remove();
    }

    documentAddSpy.mockRestore();
    documentRemoveSpy.mockRestore();
    windowAddSpy.mockRestore();
    windowRemoveSpy.mockRestore();
    instance.clear();
  }
}

// ---------------------------------------------------------------------------------------------
// The checks

const CLIENTS = "clients";
const LISTENERS = "listeners";
const OUTSIDE = "outside";

interface ObservedStep {
  readonly shown?: unknown;
  readonly calls?: unknown;
  readonly listeners?: unknown;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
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
    : violation("crash", "the driver or production threw", law, {
        actual: crash.value,
        expected: undefined,
      });
}

function isClientShown(shown: Shown): boolean {
  return shown === undefined || "client" in shown;
}

function checkClients(
  _: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const actual = stepsOf(observations);

  for (const [index, owed] of expected.steps.entries()) {
    const step = actual[index];

    const verdict =
      differs(
        "step",
        CLIENTS,
        isClientShown(owed.shown) ? step?.shown : "an error",
        isClientShown(owed.shown) ? owed.shown : "an error",
        `step ${index}: a component got another client than the provider owes`
      ) ??
      differs(
        "step",
        CLIENTS,
        step?.calls,
        owed.calls,
        `step ${index}: a client function was called more or fewer times than the provider owes`
      );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  return crashed(observations, CLIENTS) ?? pass;
}

function checkListeners(
  _: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const actual = stepsOf(observations);

  for (const [index, owed] of expected.steps.entries()) {
    const verdict = differs(
      "step",
      LISTENERS,
      actual[index]?.listeners,
      owed.listeners,
      `step ${index}: the page holds other focus or reconnect listeners than the mounted providers`
    );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  return crashed(observations, LISTENERS) ?? pass;
}

function checkOutside(
  _: History,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const actual = stepsOf(observations);

  for (const [index, owed] of expected.steps.entries()) {
    const verdict = isClientShown(owed.shown)
      ? undefined
      : differs(
          "step",
          OUTSIDE,
          actual[index]?.shown,
          owed.shown,
          `step ${index}: a component outside any provider did not get the provider's error`
        );

    if (verdict !== undefined) {
      return verdict;
    }
  }

  return crashed(observations, OUTSIDE) ?? pass;
}

// ---------------------------------------------------------------------------------------------
// Reach: constructed histories, one per state the laws need.

const STATES = [
  "a server render with a function",
  "a function's client again in the browser",
  "a mounted provider switches clients",
  "a provider unmounts",
  "two providers mounted",
  "a mounted provider with focus refetch off",
  "a mounted provider with reconnect refetch off",
  "a component outside any provider",
] as const;

const all: Refetches = { focus: true, reconnect: true };
const everyRefetch = { "function a": all, "function b": all, instance: all };

const constructed = [
  {
    name: "two server renders with one function",
    enters: ["a server render with a function"],
    build: (): History => {
      return {
        refetches: everyRefetch,
        steps: [
          { kind: "server render", source: "function a" },
          { kind: "server render", source: "function a" },
        ],
      };
    },
  },
  {
    name: "a function mounted, unmounted, and mounted again in another root",
    enters: ["a function's client again in the browser", "a provider unmounts"],
    build: (): History => {
      return {
        refetches: everyRefetch,
        steps: [
          { kind: "mount", slot: 0, source: "function a" },
          { kind: "unmount", slot: 0 },
          { kind: "mount", slot: 1, source: "function a" },
        ],
      };
    },
  },
  {
    name: "a mounted provider switches from focus-off to reconnect-off",
    enters: [
      "a mounted provider switches clients",
      "a mounted provider with focus refetch off",
      "a mounted provider with reconnect refetch off",
    ],
    build: (): History => {
      return {
        refetches: {
          "function a": { focus: false, reconnect: true },
          "function b": { focus: true, reconnect: false },
          instance: all,
        },
        steps: [
          { kind: "mount", slot: 0, source: "function a" },
          { kind: "switch client", slot: 0, source: "function b" },
        ],
      };
    },
  },
  {
    name: "two providers, then one unmounts",
    enters: ["two providers mounted", "a provider unmounts"],
    build: (): History => {
      return {
        refetches: everyRefetch,
        steps: [
          { kind: "mount", slot: 0, source: "instance" },
          { kind: "mount", slot: 1, source: "function b" },
          { kind: "render again", slot: 1 },
          { kind: "unmount", slot: 0 },
        ],
      };
    },
  },
  {
    name: "a component outside any provider",
    enters: ["a component outside any provider"],
    build: (): History => {
      return { refetches: everyRefetch, steps: [{ kind: "outside" }] };
    },
  },
] as const;

function historiesFor() {
  return { arbitrary: histories, states: STATES, runs: 40, fixedSeeds: [20_261_212], constructed };
}

function replaceStep(
  trace: readonly Observation[],
  index: number,
  change: (step: ObservedStep) => ObservedStep
): readonly Observation[] {
  let seen = -1;

  return trace.map((observation) => {
    if (observation.checkpoint !== "step" || !isObservedStep(observation.value)) {
      return observation;
    }

    seen += 1;

    return seen === index ? { ...observation, value: change(observation.value) } : observation;
  });
}

// ---------------------------------------------------------------------------------------------
// The properties: one per law, sharing the histories, the model, and the driver.

oracleProperty({
  id: "provider/clients",
  law: {
    statement:
      "For every sequence of server renders and browser roots, a QueryProvider given a function gives its components a new client from the function in each server render, and in the browser the client it made the first time it rendered with that function; a QueryProvider given a client gives that client.",
    authority:
      'SPEC.md, "SSR": "関数を渡すと、ライブラリが作り分ける。サーバーではリクエストごとに関数を呼び、ブラウザでは関数ごとに1回だけ呼んで使い続ける".',
    limits: "Two functions and one client instance.",
  },
  histories: historiesFor(),
  resolve: (history: History) => {
    return history;
  },
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkClients,
  calibrations: [
    {
      name: "the second server render gets the first render's client",
      law: CLIENTS,
      history: { constructed: "two server renders with one function" },
      corrupt: (trace) => {
        return replaceStep(trace, 1, (step) => {
          return { ...step, shown: { client: 1 }, calls: [1, 0] };
        });
      },
    },
  ],
  owns: ["src/react/query-provider.tsx", "src/core/focus.ts#mount"],
});

oracleProperty({
  id: "provider/listeners",
  law: {
    statement:
      "For every sequence, the page holds, for each mounted browser QueryProvider, one focus listener on document when its client refetches on focus and one reconnect listener on window when it refetches on reconnect, and nothing else: a QueryProvider that switches clients replaces its listeners, one that unmounts leaves no listener, and a server render adds none.",
    authority:
      'Decision by nkfr26 (GitHub nkfr26), 2026-12-12, made by the coding agent on nkfr26\'s delegation: a provider listens for focus and reconnect only while it is mounted. SPEC.md, "バンドルに入る処理": "フォーカスや再接続の監視は、モジュールを読み込んだ時点では始めない".',
    limits: "Refetching on focus and reconnect belongs to the delivery oracle.",
  },
  histories: historiesFor(),
  resolve: (history: History) => {
    return history;
  },
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkListeners,
  calibrations: [
    {
      name: "an unmounted provider keeps its listeners",
      law: LISTENERS,
      history: { constructed: "two providers, then one unmounts" },
      corrupt: (trace) => {
        return replaceStep(trace, 3, (step) => {
          return { ...step, listeners: { focus: 2, reconnect: 2, stray: 0 } };
        });
      },
    },
  ],
  owns: ["src/react/query-provider.tsx", "src/core/focus.ts#mount"],
});

oracleProperty({
  id: "provider/outside",
  law: {
    statement:
      'For every component that calls useQueryClient() outside any QueryProvider, the render throws an Error with the message "useQueryClient must be used inside a QueryProvider".',
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-12, made by the coding agent on nkfr26's delegation: useQueryClient() outside a QueryProvider throws an Error with that message.",
    limits: "A browser root with an Error Boundary.",
  },
  histories: historiesFor(),
  resolve: (history: History) => {
    return history;
  },
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check: checkOutside,
  calibrations: [
    {
      name: "the render fails with a string instead of an Error",
      law: OUTSIDE,
      history: { constructed: "a component outside any provider" },
      corrupt: (trace) => {
        return replaceStep(trace, 0, (step) => {
          return { ...step, shown: { isError: false, error: OUTSIDE_ERROR } };
        });
      },
    },
  ],
  owns: ["src/react/query-provider.tsx", "src/core/focus.ts#mount"],
});
