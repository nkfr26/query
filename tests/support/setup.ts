import { toBeInTheDocument } from "@testing-library/jest-dom/matchers";
import { cleanup } from "@testing-library/react";
import { afterEach, expect } from "vite-plus/test";

declare module "vite-plus/test" {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>> {
    toBeInTheDocument: () => R;
  }
}

expect.extend({ toBeInTheDocument });

afterEach(() => {
  cleanup();
});
