import { Profiler, StrictMode, useRef } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach } from "vite-plus/test";

const roots = new Set<Root>();

export function unmountAll(): void {
  for (const root of roots) {
    root.unmount();
  }

  roots.clear();
  document.body.replaceChildren();
}

afterEach(() => {
  unmountAll();
});

export function mount(
  ui: ReactNode,
  { strict = true }: { readonly strict?: boolean } = {}
): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.add(root);
  root.render(strict ? <StrictMode>{ui}</StrictMode> : ui);

  return container;
}

export function changes(log: readonly string[]): string[] {
  return log.filter((line, index) => {
    return index === 0 || line !== log[index - 1];
  });
}

function textOf(element: HTMLElement): string {
  return element.textContent;
}

export function CommitLog({
  log,
  selector,
  describe,
  children,
}: {
  readonly log: string[];
  readonly selector?: string;
  readonly describe?: (element: HTMLElement) => string;
  readonly children: ReactNode;
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);

  return (
    <Profiler
      id="commits"
      onRender={() => {
        const shown = [
          ...(ref.current?.querySelectorAll<HTMLElement>(selector ?? "p") ?? []),
        ].filter((element) => {
          return element.style.display !== "none";
        });

        log.push(shown.map(describe ?? textOf).join(" | "));
      }}
    >
      <div ref={ref}>{children}</div>
    </Profiler>
  );
}
