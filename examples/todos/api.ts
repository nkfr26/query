import ky from "ky";

import { createQueryClient } from "../../src/index.ts";

export const api = ky.create({ prefix: "/api" });

export function makeQueryClient() {
  return createQueryClient({
    queries: {
      // with SSR, we usually want to set some default staleTime
      // above 0 to avoid refetching immediately on the client
      staleTime: 60 * 1000,
    },
  });
}
