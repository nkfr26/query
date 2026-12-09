import { setTimeout as sleep } from "node:timers/promises";

import * as fc from "fast-check";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  defineMutation,
  defineQueries,
  QueryProvider,
  useMutation,
  useQuery,
} from "../../src/index.ts";
import type { MutationDefinition, MutationError } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";

const letters = defineQueries("letters", {
  letter: (id: number) => {
    return `letter ${id}`;
  },
});

type Updater = (old: string) => string;

function updaterAt(index: number, bug: Error | undefined): Updater {
  return (old) => {
    if (bug !== undefined) {
      throw bug;
    }

    return `${old}${index}`;
  };
}

function Page({
  rename,
  updaters,
}: {
  readonly rename: MutationDefinition<string, null, MutationError>;
  readonly updaters: readonly Updater[];
}) {
  const { data } = useQuery(letters.letter(1));
  const { mutate } = useMutation(rename);
  const [renders, setRenders] = useState(0);

  return (
    <>
      <p>{data}</p>
      <button
        type="button"
        onClick={() => {
          void mutate({
            input: "B",
            optimistic: ({ set }) => {
              for (const updater of updaters) {
                set(letters.letter(1), updater);
              }
            },
          });
        }}
      >
        rename
      </button>
      <button
        type="button"
        onClick={() => {
          setRenders(renders + 1);
        }}
      >
        {`render again ${renders}`}
      </button>
    </>
  );
}

describe("optimistic updaters that throw, for any mix of updaters and renders", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("are each reported once, however often React renders, while the others still apply", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }),
        fc.nat({ max: 4 }),
        async (throwing, renders) => {
          const reported = vi.fn<typeof globalThis.reportError>();
          vi.stubGlobal("reportError", reported);
          const client = createTestClient();
          client.set(letters.letter(1), "A");
          const sent = Promise.withResolvers<null>();

          const rename = defineMutation(async (_next: string) => {
            return await sent.promise;
          });

          const bugs = throwing.map((throws, index) => {
            return throws ? new Error(`bug ${index}`) : undefined;
          });

          const predicted = bugs
            .map((bug, index) => {
              return bug === undefined ? String(index) : "";
            })
            .join("");

          const container = document.createElement("div");
          document.body.append(container);
          const root = createRoot(container);
          root.render(
            <StrictMode>
              <QueryProvider client={client}>
                <Page
                  rename={rename}
                  updaters={bugs.map((bug, index) => {
                    return updaterAt(index, bug);
                  })}
                />
              </QueryProvider>
            </StrictMode>
          );

          const shown = () => {
            return container.querySelector("p")?.textContent;
          };

          await vi.waitFor(() => {
            expect(shown()).toBe("A");
          });
          const [renameButton, renderAgain] = container.querySelectorAll("button");
          renameButton?.click();
          await vi.waitFor(() => {
            expect(shown()).toBe(`A${predicted}`);
          });

          await inOrder(Array.from({ length: renders }).keys(), async (index) => {
            renderAgain?.click();
            await vi.waitFor(() => {
              expect(renderAgain?.textContent).toBe(`render again ${index + 1}`);
            });
          });

          await sleep(10);
          expect(shown()).toBe(`A${predicted}`);
          expect(reported.mock.calls).toStrictEqual(
            bugs.flatMap((bug) => {
              return bug === undefined ? [] : [[bug]];
            })
          );

          sent.reject(new Error("409 Conflict"));
          await vi.waitFor(() => {
            expect(shown()).toBe("A");
          });
          root.unmount();
          container.remove();
          vi.unstubAllGlobals();
        }
      ),
      { numRuns: 10 }
    );
  }, 180_000);
});
