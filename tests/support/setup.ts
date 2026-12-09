import { toBeInTheDocument } from "@testing-library/jest-dom/matchers";
import { cleanup, configure } from "@testing-library/react";
import { afterEach, expect } from "vite-plus/test";

configure({ reactStrictMode: true });

declare module "vite-plus/test" {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>> {
    toBeInTheDocument: () => R;
  }
}

expect.extend({ toBeInTheDocument });

afterEach(() => {
  cleanup();
});
