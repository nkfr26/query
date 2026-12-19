import { createNotifier } from "./notify.ts";
import type { QueryClient } from "./query-client.ts";
import { INTERNAL } from "./types.ts";
import type { QueryEntry, QueryScope } from "./types.ts";
import { matchQuery } from "./utils.ts";

export interface FetchingObserver {
  readonly scope_: QueryScope | undefined;
  readonly value_: boolean;
  readonly clears_: number;
  readonly onQueryUpdate_: (fetching: boolean, urgent: boolean) => void;
}

export interface FetchingHook {
  readonly observers_: Map<
    FetchingObserver,
    { readonly value_: boolean; readonly urgent_: boolean }
  >;
  readonly notify_: (entry: QueryEntry, urgent: boolean) => void;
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
  const observers = new Map<
    FetchingObserver,
    { readonly value_: boolean; readonly urgent_: boolean }
  >();

  const notifyObserver = createNotifier((observer: FetchingObserver, urgent) => {
    const state = observers.get(observer);

    if (state === undefined) {
      return;
    }

    const next = isFetching(client, observer.scope_);

    if (next !== state.value_ || (urgent && !state.urgent_)) {
      observers.set(observer, { value_: next, urgent_: urgent });
      observer.onQueryUpdate_(next, urgent);
    }
  });

  return {
    observers_: observers,
    notify_: (entry, urgent) => {
      for (const observer of observers.keys()) {
        if (observer.scope_ === undefined || matchQuery(observer.scope_, entry)) {
          notifyObserver(observer, urgent);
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

  observers_.set(observer, { value_: value, urgent_: urgent });

  if (value !== observer.value_) {
    observer.onQueryUpdate_(value, urgent);
  }

  return () => {
    observers_.delete(observer);
  };
}
