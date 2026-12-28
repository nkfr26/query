import { startTransition, useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { describeScope } from "../core/describe-scope.ts";
import { isFetching, observeFetching } from "../core/fetching.ts";
import type { QueryClient } from "../core/query-client.ts";
import { ENTRY, INTERNAL } from "../core/types.ts";
import type { QueryScope } from "../core/types.ts";
import { useQueryClient } from "./query-provider.tsx";
import { noSubscription } from "./use-base-query.ts";

function onClient(): boolean {
  return true;
}

function onServer(): boolean {
  return false;
}

interface Scoped {
  readonly client_: QueryClient;
  readonly scopeKey_: string | undefined;
  readonly fetching_: boolean;
  readonly idle_: symbol;
  readonly active_: symbol;
}

function scopedOf(client: QueryClient, scopeKey: string | undefined, fetching: boolean): Scoped {
  return {
    client_: client,
    scopeKey_: scopeKey,
    fetching_: fetching,
    idle_: Symbol("idle"),
    active_: Symbol("active"),
  };
}

function scopeKeyOf(scope: QueryScope): string {
  if (ENTRY in scope) {
    return `entry:${scope[ENTRY].queryHash_}`;
  }

  const { namespace, definition } = describeScope(scope);

  return `s:${JSON.stringify([namespace, definition])}`;
}

export function useIsFetching(scope?: QueryScope): boolean {
  const client = useQueryClient();
  const { clears_ } = client[INTERNAL];
  const scopeKey = scope && scopeKeyOf(scope);
  const isClient = useSyncExternalStore(noSubscription, onClient, onServer);

  // React keeps a state set during a render only when no held update waits in the same hook, so the
  // scope change has a state of its own.
  const [prev, setPrev] = useState(() => {
    return scopedOf(client, scopeKey, isFetching(client, scope));
  });

  const scoped =
    prev.client_ === client && prev.scopeKey_ === scopeKey
      ? prev
      : scopedOf(client, scopeKey, isFetching(client, scope));

  if (scoped !== prev) {
    setPrev(scoped);
  }

  const { idle_, active_ } = scoped;

  const [delivered, setDelivered] = useState(scoped.fetching_ ? active_ : idle_);

  const current = delivered === active_ || (delivered !== idle_ && scoped.fetching_);
  const rendered = isClient && current;

  const renderedClears = clears_();

  const isCurrent = useEffectEvent((idle: symbol) => {
    return idle === idle_;
  });

  const subscribe = useEffectEvent(
    (activeClient: QueryClient, activeIdle: symbol, activeTrue: symbol) => {
      return observeFetching(activeClient, {
        scope_: scope,
        value_: rendered,
        clears_: renderedClears,
        onQueryUpdate_: (fetching, urgent) => {
          // React runs passive effects after it commits, so the observer of the scope shown before can
          // still be notified.
          if (!isCurrent(activeIdle)) {
            return;
          }

          const next = fetching ? activeTrue : activeIdle;

          if (urgent) {
            setDelivered(next);
          } else {
            startTransition(() => {
              setDelivered(next);
            });
          }
        },
      });
    }
  );

  useEffect(() => {
    return subscribe(client, idle_, active_);
  }, [client, idle_, active_]);

  return rendered;
}
