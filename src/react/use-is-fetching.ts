import { startTransition, useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { describeScope } from "../core/describe-scope.ts";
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
  readonly client: QueryClient;
  readonly scopeKey: string | undefined;
  readonly fetching: boolean;
  readonly idle: symbol;
  readonly active: symbol;
}

function scopedOf(client: QueryClient, scopeKey: string | undefined, fetching: boolean): Scoped {
  return { client, scopeKey, fetching, idle: Symbol("idle"), active: Symbol("active") };
}

function scopeKeyOf(scope: QueryScope): string {
  if (ENTRY in scope) {
    return `entry:${scope[ENTRY].key}`;
  }

  const { namespace, definition } = describeScope(scope);

  return `s:${JSON.stringify([namespace, definition])}`;
}

export function useIsFetching(scope?: QueryScope): boolean {
  const client = useQueryClient();
  const { isFetching, clears } = client[INTERNAL];
  const scopeKey = scope && scopeKeyOf(scope);
  const isClient = useSyncExternalStore(noSubscription, onClient, onServer);

  // React keeps a state set during a render only when no held update waits in the same hook, so the
  // scope change has a state of its own.
  const [prev, setPrev] = useState(() => {
    return scopedOf(client, scopeKey, isFetching(scope));
  });

  const scoped =
    prev.client === client && prev.scopeKey === scopeKey
      ? prev
      : scopedOf(client, scopeKey, isFetching(scope));

  if (scoped !== prev) {
    setPrev(scoped);
  }

  const { idle, active } = scoped;

  const [delivered, setDelivered] = useState(scoped.fetching ? active : idle);

  const current = delivered === active || (delivered !== idle && scoped.fetching);
  const rendered = isClient && current;

  const renderedClears = clears();

  const subscribe = useEffectEvent(
    (activeClient: QueryClient, activeIdle: symbol, activeTrue: symbol) => {
      return activeClient[INTERNAL].observeFetching({
        scope,
        value: rendered,
        clears: renderedClears,
        deliver: (fetching, urgent) => {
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
    return subscribe(client, idle, active);
  }, [client, idle, active]);

  return rendered;
}
