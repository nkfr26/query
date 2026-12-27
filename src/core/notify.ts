export function createNotifier<R>(
  deliver: (record: R, urgent: boolean) => void
): (record: R, urgent?: boolean) => void {
  let queue: Map<R, boolean> | undefined;

  return (record, urgent = false) => {
    if (queue === undefined) {
      const originalQueue = new Map<R, boolean>();
      queue = originalQueue;

      queueMicrotask(() => {
        queue = undefined;

        for (const [changed, changedUrgently] of originalQueue) {
          deliver(changed, changedUrgently);
        }
      });
    }

    queue.set(record, urgent || queue.get(record) === true);
  };
}
