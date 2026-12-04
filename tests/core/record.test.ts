import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { isStale } from "../../src/core/record.ts";

const NOW = 100_000;

function failedAt(at: number) {
  return {
    settled: { kind: "failed", error: new Error("offline"), at },
    invalidated: false,
    fetch: null,
  } as const;
}

describe(isStale, () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("treats an entry without data as stale, even with staleTime Infinity", () => {
    expect(
      isStale({ settled: { kind: "empty" }, invalidated: false, fetch: null }, Infinity)
    ).toBeTruthy();
  });

  it("treats a failure without data as stale from 1 second after it, whatever the staleTime", () => {
    expect(isStale(failedAt(NOW - 999), 5000)).toBeFalsy();
    expect(isStale(failedAt(NOW - 1000), 5000)).toBeTruthy();
  });
});
