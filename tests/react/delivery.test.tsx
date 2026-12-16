import { setTimeout as sleep } from "node:timers/promises";

import { startTransition, Suspense, useLayoutEffect, useState, useTransition } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { ErrorBoundary } from "react-error-boundary";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { INTERNAL } from "../../src/core/types.ts";
import {
  defineQueries,
  QueryProvider,
  useIsFetching,
  useQueries,
  useQuery,
} from "../../src/index.ts";
import type { QueryClient, QueryEntry, QueryResult } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { CommitLog, mount } from "../support/mount.tsx";

function controlledQueries() {
  const calls: PromiseWithResolvers<string>[] = [];

  const fn = vi.fn<(id: number) => Promise<string>>(async () => {
    const call = Promise.withResolvers<string>();
    calls.push(call);

    return await call.promise;
  });

  return { calls, fn, letters: defineQueries("letters", { letter: fn }) };
}

function DataWithAction({
  client,
  entry,
  action,
}: {
  readonly client: QueryClient;
  readonly entry: Parameters<typeof useQuery<string>>[0];
  readonly action: Promise<undefined>;
}) {
  const { data } = useQuery(entry);
  const isFetching = useIsFetching(entry);
  const [isPending, startUpload] = useTransition();

  return (
    <>
      <p>{`data=${data} fetching=${isFetching} pending=${isPending}`}</p>
      <button
        type="button"
        onClick={() => {
          startUpload(async () => {
            await action;
          });
        }}
      >
        upload
      </button>
      <button
        type="button"
        onClick={() => {
          client.clear();
        }}
      >
        clear
      </button>
    </>
  );
}

function Letter({ entry }: { readonly entry: Parameters<typeof useQuery<string>>[0] }) {
  const { data } = useQuery(entry);

  return <p>{data}</p>;
}

function waitBusily(milliseconds: number) {
  const end = performance.now() + milliseconds;

  while (performance.now() < end) {
    continue;
  }
}

function BusyRenderFor20ms() {
  waitBusily(20);

  return null;
}

function textOf(result: QueryResult<string>, isFetching: boolean): string {
  return `${result.data} ${isFetching ? "fetching" : "idle"}`;
}

function Letters({
  one,
  two,
}: {
  readonly one: QueryEntry<string>;
  readonly two: QueryEntry<string>;
}) {
  const [left, right] = useQueries([one, two]);
  const leftFetching = useIsFetching(one);
  const rightFetching = useIsFetching(two);

  return (
    <>
      <p>{textOf(left, leftFetching)}</p>
      <p>{textOf(right, rightFetching)}</p>
    </>
  );
}

function Change({ change }: { readonly change: () => void }) {
  useLayoutEffect(() => {
    change();
  }, [change]);

  return null;
}

const actions = new Set<(value: undefined) => void>();

function render(client: QueryClient, entry: Parameters<typeof useQuery<string>>[0]) {
  const log: string[] = [];
  const action = Promise.withResolvers<undefined>();
  actions.add(action.resolve);

  const container = mount(
    <QueryProvider client={client}>
      <CommitLog log={log}>
        <Suspense fallback={<p>loading</p>}>
          <DataWithAction client={client} entry={entry} action={action.promise} />
        </Suspense>
      </CommitLog>
    </QueryProvider>
  );

  return {
    log,
    finishAction: action.resolve,
    click: (name: string) => {
      const button = [...container.querySelectorAll("button")].find((element) => {
        return element.textContent === name;
      });

      button?.click();
    },
  };
}

describe("delivering cache changes", () => {
  afterEach(() => {
    for (const finish of actions) {
      finish(undefined);
    }

    actions.clear();
  });

  it("ends the fetch that remove aborts together with a running Action", async () => {
    const { letters } = controlledQueries();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    const { log, finishAction, click } = render(client, letters.letter(1));
    await vi.waitFor(() => {
      expect(log).toStrictEqual(["data=A fetching=false pending=false"]);
    });
    await sleep(20);

    void client.invalidate(letters.letter(1));
    await vi.waitFor(() => {
      expect(log).toHaveLength(2);
    });
    click("upload");
    await vi.waitFor(() => {
      expect(log).toHaveLength(3);
    });
    client.remove(letters.letter(1));
    await sleep(50);

    expect(log).toStrictEqual([
      "data=A fetching=false pending=false",
      "data=A fetching=true pending=false",
      "data=A fetching=true pending=true",
    ]);

    finishAction(undefined);
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=A fetching=false pending=false");
    });

    expect(log).toHaveLength(4);
  });

  it("holds a change back until an unrelated Action ends", async () => {
    const { letters } = controlledQueries();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    const { log, finishAction, click } = render(client, letters.letter(1));
    await vi.waitFor(() => {
      expect(log).toStrictEqual(["data=A fetching=false pending=false"]);
    });

    click("upload");
    await vi.waitFor(() => {
      expect(log).toHaveLength(2);
    });
    client.set(letters.letter(1), "B");
    await sleep(50);

    expect(log).toStrictEqual([
      "data=A fetching=false pending=false",
      "data=A fetching=false pending=true",
    ]);

    finishAction(undefined);
    await vi.waitFor(() => {
      expect(log).toHaveLength(3);
    });

    expect(log[2]).toBe("data=B fetching=false pending=false");
  });

  it("shows a change at once when no Action runs", async () => {
    const { letters } = controlledQueries();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    const { log } = render(client, letters.letter(1));
    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    client.set(letters.letter(1), "B");
    await sleep(20);

    expect(log).toStrictEqual([
      "data=A fetching=false pending=false",
      "data=B fetching=false pending=false",
    ]);
  });

  it("shows a fetch starting during an Action, and its result after the Action", async () => {
    const { letters, calls } = controlledQueries();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    const { log, finishAction, click } = render(client, letters.letter(1));
    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click("upload");
    await vi.waitFor(() => {
      expect(log).toHaveLength(2);
    });
    void client.invalidate(letters.letter(1));
    await vi.waitFor(() => {
      expect(log).toHaveLength(3);
    });
    calls[0]?.resolve("B");
    await sleep(50);

    expect(log).toStrictEqual([
      "data=A fetching=false pending=false",
      "data=A fetching=false pending=true",
      "data=A fetching=true pending=true",
    ]);

    finishAction(undefined);
    await vi.waitFor(() => {
      expect(log).toHaveLength(4);
    });

    expect(log[3]).toBe("data=B fetching=false pending=false");
  });

  it("shows a fetch starting during an Action with the data from before the Action", async () => {
    const { letters, calls } = controlledQueries();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    const { log, finishAction, click } = render(client, letters.letter(1));
    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click("upload");
    await vi.waitFor(() => {
      expect(log).toHaveLength(2);
    });
    client.set(letters.letter(1), "B");
    await sleep(20);
    void client.invalidate(letters.letter(1));
    await vi.waitFor(() => {
      expect(log).toHaveLength(3);
    });

    expect(log[2]).toBe("data=A fetching=true pending=true");

    calls[0]?.resolve("C");
    finishAction(undefined);
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=C fetching=false pending=false");
    });
  });

  it("holds back a change to the entry a useQuery switched to until an Action ends", async () => {
    const { letters } = controlledQueries();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    client.set(letters.letter(2), "B");
    const log: string[] = [];
    const action = Promise.withResolvers<undefined>();
    actions.add(action.resolve);

    function SwitchingLetter() {
      const [id, setId] = useState(1);
      const [clicks, setClicks] = useState(0);
      const { data } = useQuery(letters.letter(id));
      const [isPending, startUpload] = useTransition();

      return (
        <>
          <p>{`data=${data} pending=${isPending} clicks=${clicks}`}</p>
          <button
            type="button"
            onClick={() => {
              setId(2);
            }}
          >
            switch
          </button>
          <button
            type="button"
            onClick={() => {
              startUpload(async () => {
                await action.promise;
              });
            }}
          >
            upload
          </button>
          <button
            type="button"
            onClick={() => {
              setClicks(clicks + 1);
            }}
          >
            click
          </button>
        </>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <CommitLog log={log}>
          <SwitchingLetter />
        </CommitLog>
      </QueryProvider>
    );

    await sleep(20);
    const [switchLetter, upload, clickOnce] = container.querySelectorAll("button");

    switchLetter?.click();
    await sleep(20);
    upload?.click();
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=B pending=true clicks=0");
    });
    client.set(letters.letter(2), "B2");
    await sleep(20);
    clickOnce?.click();
    await vi.waitFor(() => {
      expect(log.at(-1)).toContain("clicks=1");
    });

    expect(log.at(-1)).toBe("data=B pending=true clicks=1");

    action.resolve(undefined);
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=B2 pending=false clicks=1");
    });
  });

  it("holds back a change to each element of useQueries until an Action ends", async () => {
    const { letters } = controlledQueries();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    client.set(letters.letter(2), "B");
    const log: string[] = [];
    const action = Promise.withResolvers<undefined>();
    actions.add(action.resolve);

    function Pair() {
      const [first, second] = useQueries([letters.letter(1), letters.letter(2)]);
      const [clicks, setClicks] = useState(0);
      const [isPending, startUpload] = useTransition();

      return (
        <>
          <p>{`${first.data} ${second.data} pending=${isPending} clicks=${clicks}`}</p>
          <button
            type="button"
            onClick={() => {
              startUpload(async () => {
                await action.promise;
              });
            }}
          >
            upload
          </button>
          <button
            type="button"
            onClick={() => {
              setClicks(clicks + 1);
            }}
          >
            click
          </button>
        </>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <CommitLog log={log}>
          <Pair />
        </CommitLog>
      </QueryProvider>
    );

    await sleep(20);
    const [upload, clickOnce] = container.querySelectorAll("button");
    client.set(letters.letter(1), "A2");
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("A2 B pending=false clicks=0");
    });
    upload?.click();
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("A2 B pending=true clicks=0");
    });
    client.set(letters.letter(2), "B2");
    await sleep(20);
    clickOnce?.click();
    await vi.waitFor(() => {
      expect(log.at(-1)).toContain("clicks=1");
    });

    expect(log.at(-1)).toBe("A2 B pending=true clicks=1");

    action.resolve(undefined);
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("A2 B2 pending=false clicks=1");
    });
  });

  it("suspends at once on clear() even while an Action runs", async () => {
    const { letters, calls } = controlledQueries();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    const { log, click } = render(client, letters.letter(1));
    await vi.waitFor(() => {
      expect(log).toHaveLength(1);
    });

    click("upload");
    await vi.waitFor(() => {
      expect(log).toHaveLength(2);
    });
    click("clear");
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("loading");
    });

    expect(calls).toHaveLength(1);
  });

  it("reads the latest cache after clear() until the Action ends, also once a fetch starts", async () => {
    const { letters, calls } = controlledQueries();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    const log: string[] = [];
    const action = Promise.withResolvers<undefined>();
    actions.add(action.resolve);

    function Status() {
      const entry = letters.letter(1);
      const { data } = useQuery(entry);
      const isFetching = useIsFetching(entry);
      const [renders, setRenders] = useState(0);

      return (
        <>
          <p>{`data=${data} fetching=${isFetching}`}</p>
          <button
            type="button"
            onClick={() => {
              setRenders(renders + 1);
            }}
          >
            {`render=${renders}`}
          </button>
        </>
      );
    }

    function UploadButton() {
      const [isPending, startUpload] = useTransition();

      return (
        <button
          type="button"
          onClick={() => {
            startUpload(async () => {
              await action.promise;
            });
          }}
        >
          {`pending=${isPending}`}
        </button>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <CommitLog log={log} selector="p, button">
          <Suspense fallback={<p>loading</p>}>
            <Status />
          </Suspense>
          <UploadButton />
        </CommitLog>
      </QueryProvider>
    );

    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=A fetching=false | render=0 | pending=false");
    });
    container.querySelectorAll("button")[1]?.click();
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=A fetching=false | render=0 | pending=true");
    });
    client.clear();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    calls[0]?.resolve("B");
    await sleep(20);
    void client.invalidate(letters.letter(1));
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=B fetching=true | render=0 | pending=true");
    });
    calls[1]?.resolve("C");
    await sleep(20);
    container.querySelectorAll("button")[0]?.click();

    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=C fetching=true | render=1 | pending=true");
    });
  });

  it("catches up on mount with a change made while the first render yields", async () => {
    const { letters } = controlledQueries();
    const client = createTestClient();
    client.set(letters.letter(1), "A");
    const log: string[] = [];

    startTransition(() => {
      mount(
        <QueryProvider client={client}>
          <CommitLog log={log}>
            <Letter entry={letters.letter(1)} />
            <BusyRenderFor20ms />
            <BusyRenderFor20ms />
          </CommitLog>
        </QueryProvider>
      );
    });
    setTimeout(() => {
      client.set(letters.letter(1), "B");
    }, 0);

    await vi.waitFor(() => {
      expect(log).toStrictEqual(["A", "B"]);
    });
  });

  it("shows a refetch across multiple roots mounted staggered during an Action", async () => {
    const { calls, letters } = controlledQueries();
    const client = createTestClient();
    const entry = letters.letter(1);
    client.set(entry, "A");
    const action = Promise.withResolvers<undefined>();
    actions.add(action.resolve);

    function LetterStatus() {
      const { data } = useQuery(entry);
      const isFetching = useIsFetching(entry);

      return <p>{`${data} ${isFetching ? "fetching" : "idle"}`}</p>;
    }

    function UploadButton() {
      const [, startUpload] = useTransition();

      return (
        <button
          type="button"
          onClick={() => {
            startUpload(async () => {
              await action.promise;
            });
          }}
        >
          upload
        </button>
      );
    }

    const upload = mount(<UploadButton />);
    await vi.waitFor(() => {
      expect(upload.querySelector("button")).not.toBeNull();
    });
    upload.querySelector("button")?.click();
    await sleep(20);

    void client.invalidate(entry);

    const firstRoot = mount(
      <QueryProvider client={client}>
        <Suspense fallback={<p>loading</p>}>
          <LetterStatus />
        </Suspense>
      </QueryProvider>
    );

    await sleep(20);

    const secondRoot = mount(
      <QueryProvider client={client}>
        <Suspense fallback={<p>loading</p>}>
          <LetterStatus />
          <LetterStatus />
        </Suspense>
      </QueryProvider>
    );

    const shown = () => {
      return [firstRoot, secondRoot].flatMap((container) => {
        return [...container.querySelectorAll("p")].map((element) => {
          return element.textContent;
        });
      });
    };

    await sleep(20);
    expect(calls).toHaveLength(1);
    expect(shown()).toStrictEqual(["A fetching", "A fetching", "A fetching"]);

    calls[0]?.resolve("B");
    action.resolve(undefined);

    await vi.waitFor(() => {
      expect(shown()).toStrictEqual(["B idle", "B idle", "B idle"]);
    });
  });

  it.each(["clear", "fail"] as const)(
    "suspends at once when %s runs between render and subscription during an Action",
    async (kind) => {
      const { calls, letters } = controlledQueries();
      const client = createTestClient();
      const first = letters.letter(1);
      const second = letters.letter(2);
      client.set(first, "A");
      client.set(second, "Z");
      const action = Promise.withResolvers<undefined>();
      actions.add(action.resolve);

      function UploadButton() {
        const [, startUpload] = useTransition();

        return (
          <button
            type="button"
            onClick={() => {
              startUpload(async () => {
                await action.promise;
              });
            }}
          >
            upload
          </button>
        );
      }

      let changed = false;

      const change = () => {
        if (changed) {
          return;
        }

        changed = true;
        client.clear();

        if (kind === "fail") {
          for (const entry of [first, second]) {
            client.query(entry).catch(() => {});
            calls.at(-1)?.reject(new Error("offline"));
          }
        }
      };

      const upload = mount(<UploadButton />);
      await vi.waitFor(() => {
        expect(upload.querySelector("button")).not.toBeNull();
      });
      upload.querySelector("button")?.click();
      await sleep(20);

      const container = mount(
        <QueryProvider client={client}>
          <ErrorBoundary fallback={<p>failed</p>}>
            <Suspense fallback={<p>loading</p>}>
              <Letters one={first} two={second} />
            </Suspense>
          </ErrorBoundary>
          <Change change={change} />
        </QueryProvider>
      );

      const shown = () => {
        return [...container.querySelectorAll("p")].flatMap((element) => {
          return element.style.display === "none" ? [] : [element.textContent];
        });
      };

      await sleep(30);
      expect(calls).toHaveLength(2);
      expect(shown()).toStrictEqual(["loading"]);

      action.resolve(undefined);

      await vi.waitFor(() => {
        for (const call of calls) {
          call.resolve("C");
        }

        expect(shown()).toStrictEqual(kind === "clear" ? ["C idle", "C idle"] : ["failed"]);
      });
    }
  );

  it("hydrates useIsFetching without a mismatch even when a fetch is already running on the client", async () => {
    const { calls, letters } = controlledQueries();
    const serverClient = createTestClient();
    const browserClient = createTestClient();
    const entry = letters.letter(1);

    function Indicator() {
      return <p>{useIsFetching(entry) ? "fetching" : "idle"}</p>;
    }

    const serverFetch = serverClient.query(entry).catch(() => {});

    const html = renderToString(
      <QueryProvider client={serverClient}>
        <Indicator />
      </QueryProvider>
    );

    expect(html).toBe("<p>idle</p>");
    serverClient.clear();
    await serverFetch;

    const browserFetch = browserClient.query(entry).catch(() => {});

    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.append(container);
    const onRecoverableError = vi.fn<() => void>();

    const root = hydrateRoot(
      container,
      <QueryProvider client={browserClient}>
        <Indicator />
      </QueryProvider>,
      { onRecoverableError }
    );

    try {
      await vi.waitFor(() => {
        expect(container.textContent).toBe("fetching");
      });

      expect(onRecoverableError).not.toHaveBeenCalled();

      calls.at(-1)?.resolve("A");
      await browserFetch;

      await vi.waitFor(() => {
        expect(container.textContent).toBe("idle");
      });
    } finally {
      root.unmount();
      container.remove();
      browserClient.clear();
    }
  });

  it("turns useIsFetching false at once during an Action when clear() runs between render and mount", async () => {
    const { letters } = controlledQueries();
    const client = createTestClient();
    const entry = letters.letter(1);
    const action = Promise.withResolvers<undefined>();
    actions.add(action.resolve);
    const pendingFetch = client.query(entry).catch(() => {});

    function Indicator() {
      return <p>{useIsFetching(entry) ? "fetching" : "idle"}</p>;
    }

    function ClearBeforeEffect() {
      useLayoutEffect(() => {
        client.clear();
      }, []);

      return null;
    }

    function App() {
      const [show, setShow] = useState(false);
      const [isPending, startAction] = useTransition();

      return (
        <>
          <span>{isPending ? "pending" : "done"}</span>
          <button
            type="button"
            onClick={() => {
              startAction(async () => {
                await action.promise;
              });
            }}
          >
            start
          </button>
          <button
            type="button"
            onClick={() => {
              setShow(true);
            }}
          >
            mount
          </button>
          {show ? (
            <>
              <Indicator />
              <ClearBeforeEffect />
            </>
          ) : null}
        </>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <App />
      </QueryProvider>
    );

    const click = (name: string) => {
      [...container.querySelectorAll("button")]
        .find((element) => {
          return element.textContent === name;
        })
        ?.click();
    };

    await vi.waitFor(() => {
      expect(container.querySelector("span")?.textContent).toBe("done");
    });

    click("start");
    await vi.waitFor(() => {
      expect(container.querySelector("span")?.textContent).toBe("pending");
    });

    click("mount");

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("idle");
      expect(container.querySelector("span")?.textContent).toBe("pending");
    });

    action.resolve(undefined);
    await pendingFetch;

    await vi.waitFor(() => {
      expect(container.querySelector("span")?.textContent).toBe("done");
    });
  });

  it("reads fetching state on the first render when switching from an idle scope to a fetching scope", async () => {
    const { calls, letters } = controlledQueries();
    const client = createTestClient();
    const first = letters.letter(1);
    const second = letters.letter(2);
    const secondFetch = client.query(second);
    const observed: { id: number; fetching: boolean }[] = [];

    function Indicator({ id }: { readonly id: number }) {
      const fetching = useIsFetching(id === 1 ? first : second);
      observed.push({ id, fetching });

      return <p>{fetching ? "fetching" : "idle"}</p>;
    }

    function App() {
      const [id, setId] = useState(1);

      return (
        <QueryProvider client={client}>
          <Indicator id={id} />
          <button
            type="button"
            onClick={() => {
              setId(2);
            }}
          >
            switch
          </button>
        </QueryProvider>
      );
    }

    const container = mount(<App />);

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("idle");
    });

    observed.length = 0;
    container.querySelector("button")?.click();

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("fetching");
    });

    expect(observed.length).toBeGreaterThan(0);
    expect(
      observed.every((entry) => {
        return entry.id === 2 && entry.fetching;
      })
    ).toBeTruthy();

    calls[0]?.resolve("B");
    await secondFetch;

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("idle");
    });
  });

  it("updates useIsFetching when QueryProvider switches to another QueryClient", async () => {
    const { calls, letters } = controlledQueries();
    const clientA = createTestClient();
    const clientB = createTestClient();
    const entry = letters.letter(1);
    const fetchB = clientB.query(entry);
    const observed: boolean[] = [];

    function Indicator() {
      const fetching = useIsFetching(entry);
      observed.push(fetching);

      return <p>{fetching ? "fetching" : "idle"}</p>;
    }

    function App() {
      const [useB, setUseB] = useState(false);

      return (
        <QueryProvider client={useB ? clientB : clientA}>
          <Indicator />
          <button
            type="button"
            onClick={() => {
              setUseB(true);
            }}
          >
            switch
          </button>
        </QueryProvider>
      );
    }

    const container = mount(<App />);

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("idle");
    });

    observed.length = 0;
    container.querySelector("button")?.click();

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("fetching");
    });

    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every(Boolean)).toBeTruthy();

    calls[0]?.resolve("B");
    await fetchB;

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("idle");
    });
  });

  it("stops delivering fetching changes to useIsFetching after it unmounts", async () => {
    const { calls, letters } = controlledQueries();
    const client = createTestClient();
    const entry = letters.letter(1);
    const deliveries: boolean[] = [];
    const { observeFetching } = client[INTERNAL];

    vi.spyOn(client[INTERNAL], "observeFetching").mockImplementation((observer) => {
      return observeFetching({
        scope: observer.scope,
        deliver: (fetching, urgent) => {
          deliveries.push(fetching);
          observer.deliver(fetching, urgent);
        },
      });
    });

    function Indicator() {
      const fetching = useIsFetching(entry);

      return <p>{fetching ? "fetching" : "idle"}</p>;
    }

    function App() {
      const [shown, setShown] = useState(true);

      return (
        <QueryProvider client={client}>
          {shown ? <Indicator /> : null}
          <button
            type="button"
            onClick={() => {
              setShown(false);
            }}
          >
            hide
          </button>
        </QueryProvider>
      );
    }

    const container = mount(<App />);

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("idle");
    });

    container.querySelector("button")?.click();

    await vi.waitFor(() => {
      expect(container.querySelector("p")).toBeNull();
    });

    const fetch = client.query(entry);
    await sleep(20);
    expect(deliveries).toStrictEqual([]);

    calls[0]?.resolve("A");
    await fetch;
  });

  it.each([{ strict: true }, { strict: false }])(
    "reads the new client fetching state when QueryProvider switches clients (strict: $strict)",
    async ({ strict }) => {
      const { calls, letters } = controlledQueries();
      const clientA = createTestClient();
      const clientB = createTestClient();
      const entry = letters.letter(1);
      const commits: boolean[] = [];

      const fetchA = clientA.query(entry);

      function Indicator() {
        const fetching = useIsFetching(entry);

        useLayoutEffect(() => {
          commits.push(fetching);
        });

        return <p>{fetching ? "fetching" : "idle"}</p>;
      }

      function App() {
        const [which, setWhich] = useState<"A" | "B">("A");

        return (
          <QueryProvider client={which === "A" ? clientA : clientB}>
            <Indicator />
            <button
              type="button"
              onClick={() => {
                setWhich(which === "A" ? "B" : "A");
              }}
            >
              toggle
            </button>
          </QueryProvider>
        );
      }

      const container = mount(<App />, { strict });

      await vi.waitFor(() => {
        expect(container.querySelector("p")?.textContent).toBe("fetching");
      });

      commits.length = 0;
      container.querySelector("button")?.click();
      await vi.waitFor(() => {
        expect(container.querySelector("p")?.textContent).toBe("idle");
      });
      expect(commits).toStrictEqual([false]);

      calls[0]?.resolve("A");
      await fetchA;

      const fetchB = clientB.query(entry);
      await vi.waitFor(() => {
        expect(container.querySelector("p")?.textContent).toBe("fetching");
      });

      commits.length = 0;
      container.querySelector("button")?.click();
      await vi.waitFor(() => {
        expect(container.querySelector("p")?.textContent).toBe("idle");
      });
      expect(commits).toStrictEqual([false]);

      calls[1]?.resolve("B");
      await fetchB;
    }
  );

  it("reads the refetched data during an Action after clear() runs between render and mount", async () => {
    const { calls, letters } = controlledQueries();
    const client = createTestClient();
    const first = letters.letter(1);
    const second = letters.letter(2);
    client.set(first, "A");
    client.set(second, "B");
    const action = Promise.withResolvers<undefined>();
    actions.add(action.resolve);
    let refetch: Promise<string> | undefined;
    let startAction: (() => void) | undefined;
    let showPair: (() => void) | undefined;
    let rerender: (() => void) | undefined;

    function Pair({ tick }: { readonly tick: number }) {
      const [a, b] = useQueries([first, second]);

      useLayoutEffect(() => {
        if (refetch === undefined) {
          client.clear();
          refetch = client.query(first);
          client.set(second, "B2");
        }
      });

      return <p data-tick={tick}>{`${a.data} ${b.data}`}</p>;
    }

    function App() {
      const [shown, setShown] = useState(false);
      const [tick, setTick] = useState(0);
      const [, startUpload] = useTransition();

      useLayoutEffect(() => {
        startAction = () => {
          startUpload(async () => {
            await action.promise;
          });
        };

        showPair = () => {
          setShown(true);
        };

        rerender = () => {
          setTick((count) => {
            return count + 1;
          });
        };
      });

      return (
        <QueryProvider client={client}>
          <Suspense fallback={<p>loading</p>}>{shown ? <Pair tick={tick} /> : null}</Suspense>
        </QueryProvider>
      );
    }

    const container = mount(<App />);

    const visible = () => {
      return [...container.querySelectorAll("p")].flatMap((element) => {
        return element.style.display === "none" ? [] : [element.textContent];
      });
    };

    await sleep(20);
    startAction?.();
    await sleep(20);
    showPair?.();

    await vi.waitFor(() => {
      expect(refetch).toBeDefined();
      expect(visible()).toStrictEqual(["loading"]);
    });

    calls[0]?.resolve("A2");
    await expect(refetch).resolves.toBe("A2");
    rerender?.();

    await vi.waitFor(() => {
      expect(visible()).toStrictEqual(["A2 B"]);
    });

    action.resolve(undefined);

    await vi.waitFor(() => {
      expect(visible()).toStrictEqual(["A2 B2"]);
    });
  });

  it("keeps showing a fetch that ends during an Action when the previous scope starts fetching before it unsubscribes", async () => {
    const { calls, letters } = controlledQueries();
    const client = createTestClient();
    const first = letters.letter(1);
    const second = letters.letter(2);

    const secondFetch = Promise.allSettled([client.query(second)]);

    const action = Promise.withResolvers<undefined>();
    actions.add(action.resolve);
    let firstFetch: Promise<string> | undefined;
    let showSecond: (() => void) | undefined;

    function Indicator({ id }: { readonly id: number }) {
      const fetching = useIsFetching(id === 1 ? first : second);

      useLayoutEffect(() => {
        if (id === 2 && firstFetch === undefined) {
          client.remove(second);
          firstFetch = client.query(first);
        }
      });

      return <p>{fetching ? "fetching" : "idle"}</p>;
    }

    function App() {
      const [id, setId] = useState(1);

      useLayoutEffect(() => {
        showSecond = () => {
          setId(2);
        };
      });

      return (
        <QueryProvider client={client}>
          <Indicator id={id} />
        </QueryProvider>
      );
    }

    const container = mount(<App />);

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("idle");
    });

    startTransition(async () => {
      await action.promise;
    });
    // Outside an event, React runs the effects after the client's notification microtask, so the
    // previous scope's observer is still subscribed when the fetch of the first entry starts.
    showSecond?.();
    await sleep(30);

    expect(firstFetch).toBeDefined();
    expect(container.querySelector("p")?.textContent).toBe("fetching");

    action.resolve(undefined);

    await vi.waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("idle");
    });

    calls[1]?.resolve("A");
    await expect(firstFetch).resolves.toBe("A");
    await expect(secondFetch).resolves.toMatchObject([
      { status: "rejected", reason: { name: "AbortError" } },
    ]);
  });
});
