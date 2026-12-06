import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { reportGlobalError } from "../../src/core/report-global-error.ts";

describe(reportGlobalError, () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("hands the error to reportError", () => {
    const reported = vi.fn<typeof globalThis.reportError>();
    vi.stubGlobal("reportError", reported);
    const bug = new TypeError("data.id is undefined");

    reportGlobalError(bug);

    expect(reported).toHaveBeenCalledExactlyOnceWith(bug);
  });

  it("emits uncaughtException on the process where the runtime has no reportError, as React does", () => {
    vi.stubGlobal("reportError", undefined);

    const emitted = vi.spyOn(process, "emit").mockReturnValue(true);

    const bug = new TypeError("data.id is undefined");

    reportGlobalError(bug);

    expect(emitted).toHaveBeenCalledExactlyOnceWith("uncaughtException", bug);
  });

  it("throws the error from a microtask where the runtime has neither reportError nor process", () => {
    vi.stubGlobal("reportError", undefined);
    vi.stubGlobal("process", undefined);
    const queued = vi.spyOn(globalThis, "queueMicrotask").mockImplementation(() => {});
    const bug = new TypeError("data.id is undefined");

    reportGlobalError(bug);

    expect(queued).toHaveBeenCalledOnce();
    expect(queued.mock.calls[0]?.[0]).toThrow(bug);
  });
});
