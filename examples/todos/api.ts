import ky from "ky";

import { createQueryClient } from "../../src/index.ts";
import { getErrorMessage, toAppError } from "./errors.ts";
import type { AppError } from "./errors.ts";
import { toast } from "./toast.ts";

let readRequest: (() => Request | undefined) | undefined;

export function readRequestWith(read: () => Request | undefined) {
  readRequest = read;
}

export const api = ky.create({
  prefix: "/api",
  hooks: {
    init: [
      (options) => {
        const request = readRequest?.();

        if (request !== undefined) {
          options.baseUrl = request.url;
        }
      },
    ],
    beforeRequest: [
      ({ request }) => {
        const cookie = readRequest?.()?.headers.get("cookie") ?? "";

        if (cookie !== "") {
          request.headers.set("cookie", cookie);
        }
      },
    ],
  },
});

declare module "../../src/index.ts" {
  interface Register {
    mutationError: AppError;
  }
}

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
