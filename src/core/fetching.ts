import { createNotifier } from "./notify.ts";
import type { QueryClient } from "./query-client.ts";
import { INTERNAL } from "./types.ts";
import type { QueryEntry, QueryScope } from "./types.ts";
import { matchQuery } from "./utils.ts";

const DELIVERED_IDLE = 0;
const DELIVERED_PENDING_IDLE = 1;
const DELIVERED_ACTIVE = 2;

type DeliveredState =
  | typeof DELIVERED_IDLE
  | typeof DELIVERED_PENDING_IDLE
  | typeof DELIVERED_ACTIVE;

export interface FetchingObserver {
  readonly scope_: QueryScope | undefined;
  readonly value_: boolean;
  readonly clears_: number;
  readonly onQueryUpdate_: (fetching: boolean, urgent: boolean) => void;
}

export interface FetchingHook {
  readonly observers_: Map<FetchingObserver, { state_: DeliveredState }>;
  readonly notify_: (entry: QueryEntry, cleared: boolean) => void;
}

function deliveredState(fetching: boolean, urgent: boolean): DeliveredState {
  if (fetching) {
    return DELIVERED_ACTIVE;
  }

  return urgent ? DELIVERED_IDLE : DELIVERED_PENDING_IDLE;
}

export function isFetching(client: QueryClient, scope?: QueryScope): boolean {
  for (const query of client[INTERNAL].queries_.values()) {
    if (query.fetch_ !== null && (scope === undefined || matchQuery(scope, query.entry_))) {
      return true;
    }
  }

  return false;
}

function createFetchingHook(client: QueryClient): FetchingHook {
  const observers = new Map<FetchingObserver, { state_: DeliveredState }>();

  const notifyObserver = createNotifier((observer: FetchingObserver, cleared) => {
    const state = observers.get(observer);

    if (state === undefined) {
      return;
    }

    const next = isFetching(client, observer.scope_);
    const urgent = next || cleared;
    const delivery = deliveredState(next, urgent);

    if (delivery !== state.state_ && (urgent || state.state_ === DELIVERED_ACTIVE)) {
      state.state_ = delivery;
      observer.onQueryUpdate_(next, urgent);
    }
  });

  return {
    observers_: observers,
    notify_: (entry, cleared) => {
      for (const observer of observers.keys()) {
        if (observer.scope_ === undefined || matchQuery(observer.scope_, entry)) {
          notifyObserver(observer, cleared);
        }
      }
    },
  };
}

export function observeFetching(client: QueryClient, observer: FetchingObserver): () => void {
  const internals = client[INTERNAL];
  internals.hooks_.fetching_ ??= createFetchingHook(client);
  const { observers_ } = internals.hooks_.fetching_;
  const value = isFetching(client, observer.scope_);
  const urgent = value === observer.value_ || value || observer.clears_ !== internals.clears_();

  observers_.set(observer, { state_: deliveredState(value, urgent) });

  if (value !== observer.value_) {
    observer.onQueryUpdate_(value, urgent);
  }

  return () => {
    observers_.delete(observer);
  };
}
