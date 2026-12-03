import type { QueryClientInternals } from "./client.ts";

export function watchFocusAndReconnect({
  refetchOnWindowFocus,
  refetchOnReconnect,
  refetchStale,
}: QueryClientInternals): () => void {
  const controller = new AbortController();
  const { signal } = controller;

  if (refetchOnWindowFocus) {
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "visible") {
          refetchStale();
        }
      },
      { signal }
    );
  }

  if (refetchOnReconnect) {
    window.addEventListener(
      "online",
      () => {
        refetchStale();
      },
      { signal }
    );
  }

  return () => {
    controller.abort();
  };
}
