import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { report } from "../../src/core/report.ts";

describe(report, () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("hands the error to reportError", () => {
    const reported = vi.fn<typeof globalThis.reportError>();
    vi.stubGlobal("reportError", reported);
    const bug = new TypeError("data.id is undefined");

    report(bug);

    expect(reported).toHaveBeenCalledExactlyOnceWith(bug);
  });

  it("throws the error from a microtask where the runtime has no reportError", () => {
    vi.stubGlobal("reportError", undefined);
    const queued = vi.spyOn(globalThis, "queueMicrotask").mockImplementation(() => {});
    const bug = new TypeError("data.id is undefined");

    report(bug);

    expect(queued).toHaveBeenCalledOnce();
    expect(queued.mock.calls[0]?.[0]).toThrow(bug);
  });
});
