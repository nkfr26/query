import { createContext, use, useEffect } from "react";
import type { ReactNode } from "react";

import { mount } from "../core/focus.ts";
import type { QueryClient } from "../core/query-client.ts";
import { INTERNAL } from "../core/types.ts";

const QueryClientContext =
  /* @__PURE__ */
  createContext<QueryClient | null>(null);

const browserQueryClients =
  /* @__PURE__ */
  new WeakMap<() => QueryClient, QueryClient>();

function getQueryClient(makeClient: () => QueryClient): QueryClient {
  if (typeof window === "undefined") {
    return makeClient();
  }

  const existing = browserQueryClients.get(makeClient);

  if (existing !== undefined) {
    return existing;
  }

  const created = makeClient();
  browserQueryClients.set(makeClient, created);

  return created;
}

export function QueryProvider({
  client,
  children,
}: {
  readonly client: QueryClient | (() => QueryClient);
  readonly children?: ReactNode;
}): ReactNode {
  const instance = INTERNAL in client ? client : getQueryClient(client);

  useEffect(() => {
    return mount(instance[INTERNAL]);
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
