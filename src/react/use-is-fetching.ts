import { startTransition, useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { describeScope } from "../core/describe-scope.ts";
import type { QueryClient } from "../core/query-client.ts";
import { ENTRY, INTERNAL } from "../core/types.ts";
import type { QueryScope } from "../core/types.ts";
import { useQueryClient } from "./query-provider.tsx";
import { noSubscription } from "./use-base-query.ts";

const clientIds =
  /* @__PURE__ */
  new WeakMap<QueryClient, number>();

let nextClientId = 0;

function clientIdOf(client: QueryClient): number {
  const existing = clientIds.get(client);

  if (existing !== undefined) {
    return existing;
  }

  nextClientId += 1;
  clientIds.set(client, nextClientId);

  return nextClientId;
}

function onClient(): boolean {
  return false;
}

function onServer(): boolean {
  return true;
}

function scopeKeyOf(scope: QueryScope | undefined): string {
  if (scope === undefined) {
    return "all";
  }

  if (ENTRY in scope) {
    return `entry:${scope[ENTRY].key}`;
  }

  const { namespace, definition } = describeScope(scope);

  return `s:${JSON.stringify([namespace, definition])}`;
}

export function useIsFetching(scope?: QueryScope): boolean {
  const client = useQueryClient();
  const { isFetching, clears } = client[INTERNAL];
  const scopeKey = scopeKeyOf(scope);
  const key = `${clientIdOf(client)}:${scopeKey}`;
  const idle = `${key}\n0`;
  const active = `${key}\n1`;
  const isServer = useSyncExternalStore(noSubscription, onClient, onServer);

  const [state, setState] = useState<string>(() => {
    return isFetching(scope) ? active : idle;
  });

  const matching = state === active || state === idle;
  const current = matching ? state === active : isFetching(scope);

  if (!matching) {
    setState(current ? active : idle);
  }

  const rendered = !isServer && current;

  const renderedClears = clears();

  const subscribe = useEffectEvent(
    (activeClient: QueryClient, activeIdle: string, activeTrue: string) => {
      const internals = activeClient[INTERNAL];

      const unobserve = internals.observeFetching({
        scope,
        deliver: (fetching, urgent) => {
          const next = fetching ? activeTrue : activeIdle;

          const update = (previous: string): string => {
            return previous === activeTrue || previous === activeIdle ? next : previous;
          };

          if (urgent) {
            setState(update);
          } else {
            startTransition(() => {
              setState(update);
            });
          }
        },
      });

      const latest = internals.isFetching(scope);

      if (latest !== rendered) {
        const next = latest ? activeTrue : activeIdle;

        if (latest || internals.clears() !== renderedClears) {
          setState(next);
        } else {
          startTransition(() => {
            setState(next);
          });
        }
      }

      return unobserve;
    }
  );

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- subscribe() reconciles fetching changes made between render and mount, as useSyncExternalStore checks for changes when it subscribes
    return subscribe(client, idle, active);
  }, [client, idle, active]);

  return rendered;
}
