import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

describe("browser project", () => {
  it("renders a React component in Chromium", () => {
    render(<p>hello</p>);
    expect(screen.getByText("hello").tagName).toBe("P");
    expect(navigator.userAgent).toContain("Chrome");
  });
});
