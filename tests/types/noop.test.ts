import { describe, expectTypeOf, it } from "vite-plus/test";

import { noop } from "../../src/index.ts";

describe("noop types", () => {
  it("fits callbacks that return void or undefined", () => {
    expectTypeOf(noop).toExtend<() => void>();
    expectTypeOf(noop).toExtend<() => undefined>();
  });
});
