import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

describe("dom project", () => {
  it("renders a React component in happy-dom", () => {
    render(<p>hello</p>);
    expect(screen.getByText("hello").tagName).toBe("P");
  });
});
