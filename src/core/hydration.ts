import { gcDelay } from "./query-client.ts";
import type { QueryClient } from "./query-client.ts";
import { SETTLED_DATA } from "./query.ts";
import type { SettledData } from "./query.ts";
import { INTERNAL } from "./types.ts";
import { freezeInDevelopment, replaceEqualDeep } from "./utils.ts";

export interface DehydratedQuery {
  readonly key: string;
  readonly data: unknown;
  readonly at: number;
}

export type DehydratedState = readonly DehydratedQuery[];

interface Received {
  readonly settled_: SettledData<unknown>;
  readonly gcTimeout_: ReturnType<typeof setTimeout> | undefined;
}

export interface HydrationHook {
  readonly received_: Map<string, Received>;
  readonly take_: (key: string) => SettledData<unknown> | undefined;
  readonly invalidate_: () => void;
  readonly clear_: () => void;
}

function createHydrationHook(): HydrationHook {
  const received = new Map<string, Received>();

  return {
    received_: received,
    take_: (key) => {
      const arrived = received.get(key);

      if (arrived !== undefined) {
        clearTimeout(arrived.gcTimeout_);
        received.delete(key);
      }

      return arrived?.settled_;
    },
    invalidate_: () => {
      for (const [key, arrived] of received) {
        received.set(key, { ...arrived, settled_: { ...arrived.settled_, isInvalidated_: true } });
      }
    },
    clear_: () => {
      for (const { gcTimeout_ } of received.values()) {
        clearTimeout(gcTimeout_);
      }

      received.clear();
    },
  };
}

export function dehydrate(client: QueryClient): DehydratedQuery[] {
  const dehydrated: DehydratedQuery[] = [];

  for (const [key, { settled_ }] of client[INTERNAL].queries_) {
    if (
      settled_.kind_ === SETTLED_DATA &&
      !("error_" in settled_) &&
      settled_.isInvalidated_ !== true &&
      settled_.removed_ !== true
    ) {
      dehydrated.push({ key, data: settled_.data_, at: settled_.dataUpdatedAt_ });
    }
  }

  return dehydrated;
}

function holdUntilRead(
  received: Map<string, Received>,
  key: string,
  settled: SettledData<unknown>,
  delay: number | undefined
) {
  clearTimeout(received.get(key)?.gcTimeout_);

  const gcTimeout =
    delay === undefined
      ? undefined
      : setTimeout(() => {
          received.delete(key);
        }, delay);

  received.set(key, { settled_: settled, gcTimeout_: gcTimeout });
}

export function hydrate(client: QueryClient, dehydratedState: DehydratedState): void {
  const { queries_, changed_, gcTime_, hooks_ } = client[INTERNAL];
  hooks_.hydration_ ??= createHydrationHook();
  const { received_ } = hooks_.hydration_;
  const delay = gcDelay(gcTime_);

  for (const { key, data, at } of dehydratedState) {
    const query = queries_.get(key);
    const arrived = received_.get(key);
    const current = query?.settled_ ?? arrived?.settled_;

    if (current?.kind_ !== SETTLED_DATA || current.dataUpdatedAt_ <= at) {
      const previous = current?.kind_ === SETTLED_DATA ? current.data_ : undefined;
      const next = freezeInDevelopment(replaceEqualDeep(previous, data));

      const settled = { kind_: SETTLED_DATA, data_: next, dataUpdatedAt_: at } as const;

      if (query === undefined) {
        holdUntilRead(received_, key, settled, delay);
      } else {
        query.settled_ = settled;
        query.isInvalidated_ = false;
        changed_(query, !Object.is(previous, next));
      }
    }
  }
}
