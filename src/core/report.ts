// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an app function may throw any value
export function report(error: unknown): void {
  if (typeof reportError === "undefined") {
    queueMicrotask(() => {
      throw error;
    });
  } else {
    reportError(error);
  }
}
