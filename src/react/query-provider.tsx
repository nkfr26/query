import { createContext, use, useEffect } from "react";
import type { ReactNode } from "react";

import { mount } from "../core/focus.ts";
import type { QueryClient } from "../core/query-client.ts";
import { INTERNAL } from "../core/types.ts";

const QueryClientContext =
  /* @__PURE__ */
  createContext<QueryClient | null>(null);

export function QueryProvider({
  client,
  children,
}: {
  readonly client: QueryClient;
  readonly children?: ReactNode;
}): ReactNode {
  useEffect(() => {
    return mount(client[INTERNAL]);
  }, [client]);

  return <QueryClientContext value={client}>{children}</QueryClientContext>;
}

export function useQueryClient(): QueryClient {
  const client = use(QueryClientContext);

  if (client === null) {
    throw new Error("useQueryClient must be used inside a QueryProvider");
  }

  return client;
}
