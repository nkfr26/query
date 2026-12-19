import type { QueryClientInternals } from "./query-client.ts";
import { getSnapshot, isStaleByTime } from "./query.ts";

export function refetchStale({ queries_, fetch_ }: QueryClientInternals): void {
  for (const query of queries_.values()) {
    const snapshot = getSnapshot(query);

    for (const observer of query.observers_) {
      if (isStaleByTime(snapshot, observer.staleTime_())) {
        fetch_(query.entry_);

        break;
      }
    }
  }
}

export function mount(internals: QueryClientInternals): () => void {
  const { refetchOnWindowFocus_, refetchOnReconnect_ } = internals;
  const controller = new AbortController();
  const { signal } = controller;

  if (refetchOnWindowFocus_) {
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "visible") {
          refetchStale(internals);
        }
      },
      { signal }
    );
  }

  if (refetchOnReconnect_) {
    window.addEventListener(
      "online",
      () => {
        refetchStale(internals);
      },
      { signal }
    );
  }

  return () => {
    controller.abort();
  };
}
