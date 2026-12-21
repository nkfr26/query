/*
This oracle owns how `createNotifier` batches notifications into a microtask, checked on the
calls it makes to `deliver`. It owns `src/core/notify.ts#createNotifier`.

```ts
const notify = createNotifier(deliver);
notify(1, true);
notify(1, false);
notify(2, false);
// → deliver(1, true), deliver(2, false) in the next microtask
```

Why does a record notified twice in one turn reach `deliver` once? A turn is the synchronous code
before the next microtask. The first notification of a turn opens a batch and queues one
microtask; every later notification of the same turn joins that batch, one entry per record in
the order first notified, with `urgent` true when any notification for that record was urgent.
When the microtask runs, it closes the batch and delivers its entries in order. A notification
made while `deliver` runs happens after the turn's batch was closed, so it opens the next batch
for a later microtask.

The laws, from SPEC.md ("設計判断" > "実装の前提") and CONCURRENT_STORES.md:

- Batches. For every sequence of synchronous notifications, `deliver` is not called during the
  turn; a later microtask calls it once for each notified record, in first-notified order, with
  `urgent` true when any notification for that record in the turn was urgent. A notification made
  while `deliver` runs is delivered in a later microtask, after the batch being delivered.

How the oracle knows: the model folds each turn's notifications into the batch the law predicts
and joins the turns in order. The driver calls `createNotifier`, records that nothing was
delivered synchronously, notifies each turn, and lets the next turn be notified while the first
record of the current batch is delivered; after the microtasks it records the delivered entries.
The check compares both records with the model.

Limits: records are numbers 0 to 4, a turn holds 1 to 8 notifications, and at most 4 turns run.
A later turn is notified while the first record of the previous batch is delivered; notifications
made while another record of a batch is delivered are not varied.
*/

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";

import { createNotifier } from "../../src/core/notify.ts";

interface Notice {
  readonly record: number;
  readonly urgent: boolean;
}

interface History {
  readonly turns: readonly (readonly Notice[])[];
}

interface Expected {
  readonly deliveries: readonly Notice[];
  readonly reach: ReadonlySet<string>;
}

const NOTIFY_LAW = "notify/batches";

const STATES = [
  "same record notified twice in one turn",
  "urgent true after false in one turn",
  "urgent false after true in one turn",
  "two records in one turn",
  "notification made while delivering",
] as const;

const noticeArb: fc.Arbitrary<Notice> = fc.record({
  record: fc.integer({ min: 0, max: 4 }),
  urgent: fc.boolean(),
});

const turnArb: fc.Arbitrary<readonly Notice[]> = fc.array(noticeArb, {
  minLength: 1,
  maxLength: 8,
});

const historyArb: fc.Arbitrary<History> = fc.record({
  turns: fc.array(turnArb, { minLength: 1, maxLength: 4 }),
});

function batchOf(notices: readonly Notice[]): Notice[] {
  const delivered = new Map<number, boolean>();

  for (const { record, urgent } of notices) {
    delivered.set(record, urgent || delivered.get(record) === true);
  }

  return [...delivered].map(([record, urgent]) => {
    return { record, urgent };
  });
}

function turnStates(turn: readonly Notice[]): Set<string> {
  const reach = new Set<string>();
  const records = new Set<number>();
  const lastUrgent = new Map<number, boolean>();

  for (const { record, urgent } of turn) {
    if (records.has(record)) {
      reach.add("same record notified twice in one turn");
    }

    const previous = lastUrgent.get(record);

    if (previous === false && urgent) {
      reach.add("urgent true after false in one turn");
    } else if (previous === true && !urgent) {
      reach.add("urgent false after true in one turn");
    }

    records.add(record);
    lastUrgent.set(record, urgent);
  }

  if (records.size >= 2) {
    reach.add("two records in one turn");
  }

  return reach;
}

function reachOf(history: History): Set<string> {
  const reach = new Set<string>();

  if (history.turns.length > 1) {
    reach.add("notification made while delivering");
  }

  for (const turn of history.turns) {
    for (const state of turnStates(turn)) {
      reach.add(state);
    }
  }

  return reach;
}

const constructed = [
  {
    name: "same record false then true",
    enters: ["same record notified twice in one turn", "urgent true after false in one turn"],
    build: (): History => {
      return {
        turns: [
          [
            { record: 1, urgent: false },
            { record: 1, urgent: true },
          ],
        ],
      };
    },
  },
  {
    name: "same record true then false",
    enters: ["same record notified twice in one turn", "urgent false after true in one turn"],
    build: (): History => {
      return {
        turns: [
          [
            { record: 1, urgent: true },
            { record: 1, urgent: false },
          ],
        ],
      };
    },
  },
  {
    name: "two records in first-notified order",
    enters: ["two records in one turn"],
    build: (): History => {
      return {
        turns: [
          [
            { record: 2, urgent: false },
            { record: 1, urgent: true },
          ],
        ],
      };
    },
  },
  {
    name: "notification made while delivering",
    enters: ["notification made while delivering"],
    build: (): History => {
      return { turns: [[{ record: 1, urgent: false }], [{ record: 2, urgent: true }]] };
    },
  },
];

function model(history: History): Expected {
  return { deliveries: history.turns.flatMap(batchOf), reach: reachOf(history) };
}

async function flushMicrotasks(times = 60): Promise<void> {
  if (times <= 0) {
    return;
  }

  await Promise.resolve();
  await flushMicrotasks(times - 1);
}

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const delivered: Notice[] = [];
  let nextTurn = 1;
  let open = false;

  const notify = createNotifier<number>((record, urgent) => {
    if (!open) {
      open = true;
      queueMicrotask(() => {
        open = false;
      });

      const turn = history.turns[nextTurn];
      nextTurn += 1;

      if (turn !== undefined) {
        for (const notice of turn) {
          notify(notice.record, notice.urgent);
        }
      }
    }

    delivered.push({ record, urgent });
  });

  for (const notice of history.turns[0] ?? []) {
    notify(notice.record, notice.urgent);
  }

  observe("synchronous", [...delivered]);
  await flushMicrotasks();
  observe("deliveries", delivered);
}

function observed(trace: readonly Observation[], checkpoint: string): unknown {
  return trace.find((entry) => {
    return entry.checkpoint === checkpoint;
  })?.value;
}

function check(_history: History, trace: readonly Observation[], expected: Expected): Verdict {
  return (
    differs(
      "synchronous",
      NOTIFY_LAW,
      observed(trace, "synchronous"),
      [],
      "deliveries before the microtask"
    ) ??
    differs(
      "deliveries",
      NOTIFY_LAW,
      observed(trace, "deliveries"),
      expected.deliveries,
      "deliveries"
    ) ??
    pass
  );
}

oracleProperty({
  id: NOTIFY_LAW,
  law: {
    statement:
      "For every sequence of synchronous notifications, deliver is not called during the turn; a later microtask calls it once for each notified record, in first-notified order, with urgent true when any notification for that record in the turn was urgent. A notification made while deliver runs is delivered in a later microtask, after the batch being delivered.",
    authority:
      'SPEC.md, "設計判断" > "実装の前提": "キャッシュの変更は microtask でまとめて届ける", and "キャッシュの変更の届け方": "消したエントリへ clear() と同じ microtask の間に書いた値も、消したことと一緒に transition の外で届く"; CONCURRENT_STORES.md: "同じ microtask 内の複数回の通知は通知先ごとに 1 回にまとまり、1 回でも urgent: true が含まれれば urgent: true で届く".',
    limits:
      "Records are numbers 0 to 4, a turn holds 1 to 8 notifications, and at most 4 turns run. A later turn is notified while the first record of the previous batch is delivered; notifications made while another record of a batch is delivered are not varied.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 100,
    fixedSeeds: [20_261_221],
    states: STATES,
    constructed,
  },
  model,
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: drive,
  check,
  calibrations: [
    {
      name: "urgent is dropped from a repeated record",
      law: NOTIFY_LAW,
      history: { constructed: "same record false then true" },
      corrupt: (trace) => {
        return trace.map((entry) => {
          return entry.checkpoint === "deliveries"
            ? { ...entry, value: [{ record: 1, urgent: false }] }
            : entry;
        });
      },
    },
    {
      name: "a repeated record is delivered twice",
      law: NOTIFY_LAW,
      history: { constructed: "same record false then true" },
      corrupt: (trace) => {
        return trace.map((entry) => {
          return entry.checkpoint === "deliveries"
            ? {
                ...entry,
                value: [
                  { record: 1, urgent: true },
                  { record: 1, urgent: true },
                ],
              }
            : entry;
        });
      },
    },
  ],
  owns: ["src/core/notify.ts#createNotifier"],
});
