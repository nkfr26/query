import { setTimeout as sleep } from "node:timers/promises";

import { startTransition, Suspense, useLayoutEffect, useState, useTransition } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { defineQueries, QueryProvider, useQueries, useQuery } from "../../src/index.ts";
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
  const { data, isFetching } = useQuery(entry);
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

function textOf(result: QueryResult<string>): string {
  return `${result.data} ${result.isFetching ? "fetching" : "idle"}`;
}

function Letters({
  one,
  two,
}: {
  readonly one: QueryEntry<string>;
  readonly two: QueryEntry<string>;
}) {
  const [left, right] = useQueries([one, two]);

  return (
    <>
      <p>{textOf(left)}</p>
      <p>{textOf(right)}</p>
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
      const { data, isFetching } = useQuery(letters.letter(1));

      return <p>{`data=${data} fetching=${isFetching}`}</p>;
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
      expect(log.at(-1)).toBe("data=A fetching=false | pending=false");
    });
    container.querySelector("button")?.click();
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=A fetching=false | pending=true");
    });
    client.clear();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    calls[0]?.resolve("B");
    await sleep(20);
    void client.invalidate(letters.letter(1));
    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=B fetching=true | pending=true");
    });
    calls[1]?.resolve("C");
    await sleep(20);
    void client.invalidate(letters.letter(1));

    await vi.waitFor(() => {
      expect(log.at(-1)).toBe("data=C fetching=true | pending=true");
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
      const { data, isFetching } = useQuery(entry);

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

  it("holds a prior fetch failure when starting to read error during an Action", async () => {
    const { calls, letters } = controlledQueries();
    const client = createTestClient();
    const entry = letters.letter(1);
    const steady = letters.letter(2);
    client.set(entry, "A");
    client.set(steady, "Z");
    const action = Promise.withResolvers<undefined>();
    actions.add(action.resolve);

    function Reader({ readError }: { readonly readError: boolean }) {
      const [result, other] = useQueries([entry, steady]);

      return (
        <>
          <p>
            {readError
              ? `data=${result.data} error=${result.error instanceof Error ? result.error.message : String(result.error)}`
              : `data=${result.data}`}
          </p>
          <p>{other.data}</p>
        </>
      );
    }

    function Screen() {
      const [readError, setReadError] = useState(false);
      const [, startUpload] = useTransition();

      return (
        <>
          <Suspense fallback={<p>loading</p>}>
            <Reader readError={readError} />
          </Suspense>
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
              setReadError(true);
            }}
          >
            error
          </button>
        </>
      );
    }

    const container = mount(
      <QueryProvider client={client}>
        <Screen />
      </QueryProvider>
    );

    const shown = () => {
      return container.querySelector("p")?.textContent;
    };

    await vi.waitFor(() => {
      expect(shown()).toBe("data=A");
    });

    const [uploadButton, errorButton] = container.querySelectorAll("button");
    uploadButton?.click();
    await sleep(20);

    void client.invalidate(entry);
    calls.at(-1)?.reject(new Error("offline"));
    await sleep(20);

    errorButton?.click();
    await sleep(20);
    expect(shown()).toBe("data=A error=undefined");

    action.resolve(undefined);

    await vi.waitFor(() => {
      expect(shown()).toBe("data=A error=offline");
    });
  });
});
