import { setImmediate as flushPromises } from "node:timers/promises";

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { ENTRY, INTERNAL } from "../../src/core/types.ts";
import { defineQueries, infinite } from "../../src/index.ts";
import type { InfiniteData, QueryClient, QueryEntry } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { inOrder } from "../support/in-order.ts";

interface Page {
  readonly epoch: number;
  readonly param: number;
  readonly next: number | null;
}

interface Call {
  readonly settle: (ok: boolean) => void;
}

type Step =
  | { readonly kind: "nextPage" }
  | { readonly kind: "invalidate" }
  | { readonly kind: "observe" }
  | { readonly kind: "unobserve" }
  | { readonly kind: "query" }
  | { readonly kind: "clear"; readonly query: boolean }
  | { readonly kind: "settle"; readonly index: number; readonly ok: boolean };

const steps: fc.Arbitrary<Step[]> = fc.array(
  fc.oneof(
    fc.record({ kind: fc.constant("nextPage") }),
    fc.record({ kind: fc.constant("invalidate") }),
    fc.record({ kind: fc.constant("observe") }),
    fc.record({ kind: fc.constant("unobserve") }),
    fc.record({ kind: fc.constant("query") }),
    fc.record({ kind: fc.constant("clear"), query: fc.boolean() }),
    fc.record({ kind: fc.constant("settle"), index: fc.nat(), ok: fc.boolean() }),
    fc.record({ kind: fc.constant("settle"), index: fc.nat(), ok: fc.boolean() })
  ),
  { maxLength: 40, size: "medium" }
);

function pagedServer() {
  const pending: Call[] = [];
  const server = { epoch: 0, pending };

  const queries = defineQueries("projects", {
    list: infinite({
      fn: async (_: undefined, { pageParam }: { readonly pageParam: number }) => {
        const call = Promise.withResolvers<Page>();
        const { epoch } = server;
        const next = pageParam < 4 ? pageParam + 1 : null;

        pending.push({
          settle: (ok) => {
            if (ok) {
              call.resolve({ epoch, param: pageParam, next });
            } else {
              call.reject(new Error(`page ${pageParam} failed`));
            }
          },
        });

        return await call.promise;
      },
      initialPageParam: 0,
      getNextPageParam: ({ lastPage }) => {
        return lastPage.next;
      },
    }),
  });

  return { server, entry: queries.list() };
}

async function fetchNextPage(
  client: QueryClient,
  entry: QueryEntry<InfiniteData<Page, number>>
): Promise<void> {
  await entry[ENTRY].definition_.behavior_?.fetchNextPage_(client, entry);
}

function observe(client: QueryClient, entry: QueryEntry): () => void {
  return client[INTERNAL].observe_(entry, {
    onQueryUpdate_: () => {},
    receive_: () => {},
    staleTime_: () => {
      return 0;
    },
  });
}

function pagedClient() {
  const { server, entry } = pagedServer();
  const client = createTestClient();
  const unobserves: (() => void)[] = [];
  const nextPages: { settled: boolean }[] = [];
  let askedSinceClear = 0;

  const check = () => {
    const { pages, pageParams } = client.get(entry) ?? { pages: [], pageParams: [] };

    expect(
      new Set(
        pages.map(({ epoch }) => {
          return epoch;
        })
      ).size
    ).toBeLessThanOrEqual(1);
    expect(pageParams).toStrictEqual(
      pages.map((_, index) => {
        return index;
      })
    );
    expect(pages.length).toBeLessThanOrEqual(1 + askedSinceClear);
  };

  const apply = (step: Step) => {
    switch (step.kind) {
      case "nextPage": {
        const call = { settled: false };
        askedSinceClear += 1;
        nextPages.push(call);

        void fetchNextPage(client, entry).finally(() => {
          call.settled = true;
        });
        break;
      }

      case "invalidate": {
        server.epoch += 1;
        void client.invalidate(entry);
        break;
      }

      case "observe": {
        unobserves.push(observe(client, entry));
        break;
      }

      case "unobserve": {
        unobserves.pop()?.();
        break;
      }

      case "query": {
        client.query(entry).catch(() => {});
        break;
      }

      case "clear": {
        server.epoch += 1;
        askedSinceClear = 0;
        client.clear();

        if (step.query) {
          client.query(entry).catch(() => {});
        }

        break;
      }

      case "settle": {
        const [call] = server.pending.splice(step.index % (server.pending.length || 1), 1);
        call?.settle(step.ok);
        break;
      }

      default: {
        break;
      }
    }
  };

  const drain = async (ok: boolean, rounds = 20): Promise<void> => {
    if (rounds === 0 || server.pending.length === 0) {
      return;
    }

    for (const call of server.pending.splice(0)) {
      call.settle(ok);
    }

    await flushPromises();
    check();
    await drain(ok, rounds - 1);
  };

  return { server, nextPages, check, apply, drain };
}

describe("fetchNextPage, for any sequence of operations and fetch results", () => {
  it("never mixes pages from before an invalidate or clear() with later ones, never adds a page it was not asked for, and stops fetching", async () => {
    await fc.assert(
      fc.asyncProperty(steps, fc.boolean(), async (sequence, failAtEnd) => {
        const { server, nextPages, check, apply, drain } = pagedClient();

        await inOrder(sequence.values(), async (step) => {
          apply(step);
          await flushPromises();
          check();
        });

        await drain(!failAtEnd);
        expect(server.pending).toStrictEqual([]);
        expect(
          nextPages.every(({ settled }) => {
            return settled;
          })
        ).toBeTruthy();
      }),
      {
        numRuns: 1000,
        examples: [
          [
            [
              { kind: "query" },
              { kind: "settle", index: 0, ok: true },
              { kind: "invalidate" },
              { kind: "nextPage" },
            ],
            true,
          ],
          [
            [
              { kind: "query" },
              { kind: "settle", index: 0, ok: true },
              { kind: "nextPage" },
              { kind: "invalidate" },
            ],
            true,
          ],
          [
            [
              { kind: "query" },
              { kind: "settle", index: 0, ok: true },
              { kind: "nextPage" },
              { kind: "clear", query: true },
              { kind: "settle", index: 1, ok: true },
            ],
            false,
          ],
        ],
      }
    );
  });
});
