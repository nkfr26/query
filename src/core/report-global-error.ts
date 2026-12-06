// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an app function may throw any value
export function reportGlobalError(error: unknown): void {
  if (typeof reportError !== "undefined") {
    reportError(error);
  } else if (typeof process === "undefined") {
    queueMicrotask(() => {
      throw error;
    });
  } else {
    process.emit("uncaughtException", error);
  }
}

export function attempt<T>(call: () => T): T | undefined {
  try {
    return call();
  } catch (error) {
    reportGlobalError(error);

    return undefined;
  }
}
