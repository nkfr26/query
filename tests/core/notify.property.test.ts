import { setImmediate as flushPromises } from "node:timers/promises";

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { createNotifier } from "../../src/core/notify.ts";

interface Notice {
  readonly record: number;
  readonly urgent: boolean;
}

const phases = fc.array(
  fc.array(fc.record({ record: fc.nat({ max: 4 }), urgent: fc.boolean() }), {
    minLength: 1,
    maxLength: 8,
  }),
  { minLength: 1, maxLength: 4 }
);

function batchOf(notices: readonly Notice[]): Notice[] {
  const delivered = new Map<number, boolean>();

  for (const { record, urgent } of notices) {
    delivered.set(record, urgent || delivered.get(record) === true);
  }

  return [...delivered].map(([record, urgent]) => {
    return { record, urgent };
  });
}

describe("notifications, for any notifications, also those made while delivering", () => {
  it("are delivered a microtask later, each record once per batch, urgent if any was, in first-notified order", async () => {
    await fc.assert(
      fc.asyncProperty(phases, async ([first = [], ...later]) => {
        const upcoming = [...later];
        const batches: Notice[][] = [];
        let open = false;

        const notify = createNotifier((record: number, urgent: boolean) => {
          if (!open) {
            open = true;
            batches.push([]);
            queueMicrotask(() => {
              open = false;
            });

            for (const notice of upcoming.shift() ?? []) {
              notify(notice.record, notice.urgent);
            }
          }

          batches.at(-1)?.push({ record, urgent });
        });

        for (const notice of first) {
          notify(notice.record, notice.urgent);
        }

        expect(batches).toStrictEqual([]);
        await flushPromises();
        expect(batches).toStrictEqual([first, ...later].map(batchOf));
      }),
      { numRuns: 500 }
    );
  });
});
