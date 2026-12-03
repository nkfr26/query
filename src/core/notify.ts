export function createNotifier<R>(
  deliver: (record: R, urgent: boolean) => void
): (record: R, urgent: boolean) => void {
  let pending: Map<R, boolean> | undefined;

  return (record, urgent) => {
    if (pending === undefined) {
      const batch = new Map<R, boolean>();
      pending = batch;

      queueMicrotask(() => {
        pending = undefined;

        for (const [changed, changedUrgently] of batch) {
          deliver(changed, changedUrgently);
        }
      });
    }

    pending.set(record, urgent || pending.get(record) === true);
  };
}
