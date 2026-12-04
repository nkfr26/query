import { describe, expect, it, vi } from "vite-plus/test";

import { createNotifier } from "../../src/core/notify.ts";

describe(createNotifier, () => {
  it("delivers each changed record once per microtask, urgently if any of its changes was", async () => {
    const deliver = vi.fn<(record: string, urgent: boolean) => void>();
    const notify = createNotifier(deliver);

    notify("fetching", true);
    notify("fetching", false);
    notify("written", false);
    await Promise.resolve();

    expect(deliver.mock.calls).toStrictEqual([
      ["fetching", true],
      ["written", false],
    ]);
  });
});
