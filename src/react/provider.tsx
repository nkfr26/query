import { createContext, use, useEffect } from "react";
import type { ReactNode } from "react";

import type { QueryClient } from "../core/client.ts";
import { watchFocusAndReconnect } from "../core/focus.ts";
import { INTERNAL } from "../core/types.ts";

const QueryClientContext =
  /* @__PURE__ */
  createContext<QueryClient | null>(null);

const browserClients =
  /* @__PURE__ */
  new WeakMap<() => QueryClient, QueryClient>();

function clientFrom(makeClient: () => QueryClient): QueryClient {
  if (typeof window === "undefined") {
    return makeClient();
  }

  const existing = browserClients.get(makeClient);

  if (existing !== undefined) {
    return existing;
  }

  const created = makeClient();
  browserClients.set(makeClient, created);

  return created;
}

export function QueryProvider({
  client,
  children,
}: {
  readonly client: QueryClient | (() => QueryClient);
  readonly children?: ReactNode;
}): ReactNode {
  const instance = INTERNAL in client ? client : clientFrom(client);

  useEffect(() => {
    return watchFocusAndReconnect(instance[INTERNAL]);
  }, [instance]);

  return <QueryClientContext value={instance}>{children}</QueryClientContext>;
}

export function useQueryClient(): QueryClient {
  const client = use(QueryClientContext);

  if (client === null) {
    throw new Error("useQueryClient must be used inside a QueryProvider");
  }

  return client;
}
