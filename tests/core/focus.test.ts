import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { mount } from "../../src/core/focus.ts";
import { INTERNAL } from "../../src/core/types.ts";
import { defineQueries } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "hidden";
}

function showStaleEntry() {
  const fn = vi.fn<() => string[]>(() => {
    return ["home"];
  });

  const labelQueries = defineQueries("labels", { list: fn });
  const client = createTestClient();

  client[INTERNAL].observe_(labelQueries.list(), {
    onQueryUpdate_: vi.fn<() => void>(),
    receive_: vi.fn<() => void>(),
    staleTime_: () => {
      return 0;
    },
  });

  return { fn, client };
}

describe(mount, () => {
  let page: FakeDocument;

  beforeEach(() => {
    page = new FakeDocument();
    vi.stubGlobal("document", page);
    vi.stubGlobal("window", new EventTarget());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("refetches a stale shown entry when the page becomes visible, not when it is hidden", () => {
    const { fn, client } = showStaleEntry();
    mount(client[INTERNAL]);

    page.dispatchEvent(new Event("visibilitychange"));

    expect(fn).not.toHaveBeenCalled();

    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));

    expect(fn).toHaveBeenCalledOnce();
  });

  it("stops refetching once the returned function is called", () => {
    const { fn, client } = showStaleEntry();
    const stop = mount(client[INTERNAL]);

    stop();
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));

    expect(fn).not.toHaveBeenCalled();
  });
});
