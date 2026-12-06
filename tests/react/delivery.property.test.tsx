import { setTimeout as sleep } from "node:timers/promises";

import * as fc from "fast-check";
import { Profiler, Suspense, useState, useTransition } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { defineQueries, QueryProvider, useQuery, useQueryClient } from "../../src/index.ts";
import type { QueryClient } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";

function controlledQueries() {
  const calls: PromiseWithResolvers<string>[] = [];

  const fn = vi.fn<(id: number) => Promise<string>>(async () => {
    const call = Promise.withResolvers<string>();
    calls.push(call);

    return await call.promise;
  });

  return { calls, letters: defineQueries("letters", { letter: fn }) };
}

type Step =
  | { readonly kind: "resolve"; readonly letter: string }
  | { readonly kind: "invalidate" }
  | { readonly kind: "set"; readonly letter: string }
  | { readonly kind: "render" };

const letter = fc.constantFrom("B", "C", "D", "E", "F");

const steps: fc.Arbitrary<Step[]> = fc.array(
  fc.oneof(
    fc.record({ kind: fc.constant("resolve"), letter }),
    fc.record({ kind: fc.constant("invalidate") }),
    fc.record({ kind: fc.constant("set"), letter }),
    fc.record({ kind: fc.constant("render") })
  ),
  { minLength: 1, maxLength: 12 }
);

interface Commit {
  readonly shown: string;
  readonly read: string | undefined;
}

function Status({ entry }: { readonly entry: Parameters<typeof useQuery<string>>[0] }) {
  const { data, isFetching } = useQuery(entry);
  const read = useQueryClient().get(entry);

  return (
    <p title={isFetching ? "fetching" : "idle"} data-read={read ?? ""}>
      {data}
    </p>
  );
}

function Screen({
  entry,
  action,
}: {
  readonly entry: Parameters<typeof useQuery<string>>[0];
  readonly action: Promise<undefined>;
}) {
  const [, startUpload] = useTransition();
  const [renders, setRenders] = useState(0);

  return (
    <>
      <Suspense fallback={<p>loading</p>}>
        <Status entry={entry} />
      </Suspense>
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
          setRenders(renders + 1);
        }}
      >
        {`render ${renders}`}
      </button>
    </>
  );
}

function render(client: QueryClient, entry: Parameters<typeof useQuery<string>>[0]) {
  const commits: Commit[] = [];
  const action = Promise.withResolvers<undefined>();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  root.render(
    <QueryProvider client={client}>
      <Profiler
        id="commits"
        onRender={() => {
          const shown = [...container.querySelectorAll("p")].find((element) => {
            return element.style.display !== "none";
          });

          commits.push({ shown: shown?.textContent ?? "", read: shown?.dataset["read"] });
        }}
      >
        <Screen entry={entry} action={action.promise} />
      </Profiler>
    </QueryProvider>
  );

  const click = (index: number) => {
    container.querySelectorAll("button")[index]?.click();
  };

  return {
    commits,
    upload: () => {
      click(0);
    },
    rerender: () => {
      click(1);
    },
    endAction: () => {
      action.resolve(undefined);
    },
    unmount: () => {
      root.unmount();
      container.remove();
    },
  };
}

describe("a component whose data clear() removed during an Action, for any later changes", () => {
  it("shows the cache it read in every render during the Action, and the newest cache after it", async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (sequence) => {
        const { calls, letters } = controlledQueries();
        const client = createTestClient();
        const entry = letters.letter(1);
        client.set(entry, "A");
        const screen = render(client, entry);

        await vi.waitFor(() => {
          expect(screen.commits.at(-1)?.shown).toBe("A");
        });
        screen.upload();
        await sleep(20);
        client.clear();
        await sleep(20);
        const cleared = screen.commits.length;

        await inOrder(sequence.values(), async (step) => {
          if (step.kind === "resolve") {
            calls.at(-1)?.resolve(step.letter);
          } else if (step.kind === "invalidate") {
            void client.invalidate(entry);
          } else if (step.kind === "set") {
            client.set(entry, step.letter);
          } else {
            screen.rerender();
          }

          await sleep(20);
        });

        expect(
          screen.commits.slice(cleared).filter(({ shown, read }) => {
            return read !== undefined && shown !== read;
          })
        ).toStrictEqual([]);

        screen.endAction();

        await vi.waitFor(() => {
          expect(screen.commits.at(-1)?.shown).toBe(client.get(entry) ?? "loading");
        });

        screen.unmount();

        for (const call of calls) {
          call.resolve("Z");
        }
      }),
      {
        numRuns: 8,
        examples: [
          [
            [
              { kind: "resolve", letter: "B" },
              { kind: "invalidate" },
              { kind: "resolve", letter: "D" },
            ],
          ],
        ],
      }
    );
  }, 180_000);
});
