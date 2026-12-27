import ky from "ky";

import { createQueryClient } from "../../src/index.ts";
import { getErrorMessage, toAppError } from "./errors.ts";
import type { AppError } from "./errors.ts";
import { toast } from "./toast.ts";

// #region request
let getRequest: (() => Request | undefined) | undefined;

export function readRequestWith(read: () => Request | undefined) {
  getRequest = read;
}

export const api = ky.create({
  prefix: "/api",
  hooks: {
    init: [
      (options) => {
        const request = getRequest?.();

        if (request !== undefined) {
          options.baseUrl = request.url;
        }
      },
    ],
    beforeRequest: [
      ({ request }) => {
        const cookie = getRequest?.()?.headers.get("cookie") ?? "";

        if (cookie !== "") {
          request.headers.set("cookie", cookie);
        }
      },
    ],
  },
});
// #endregion request

// #region register
declare module "../../src/index.ts" {
  interface Register {
    mutationError: AppError;
  }
}
// #endregion register

// #region make-query-client
export function makeQueryClient() {
  return createQueryClient({
    queries: {
      // with SSR, we usually want to set some default staleTime
      // above 0 to avoid refetching immediately on the client
      staleTime: 60 * 1000,
      onError: (error, { hasData }) => {
        // only show error toasts if we already have data in the cache
        // which indicates a failed background update
        if (hasData) {
          toast.error(getErrorMessage(error, "Something went wrong"));
        }
      },
    },
    mutations: { toError: toAppError },
  });
}
// #endregion make-query-client
