import { describe, expect, it } from "vite-plus/test";

import * as core from "../src/core/index.ts";
import * as pkg from "../src/index.ts";
import * as react from "../src/react/index.ts";

describe("@nkfr26/query", () => {
  it("exports the core and react APIs", () => {
    expect({ ...pkg }).toStrictEqual({ ...core, ...react });
  });
});
