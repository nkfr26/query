import { act, startTransition } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { vi } from "vite-plus/test";

const TRANSITION_LANES = 10;
const TRANSITION_LANE_10 = 0b10_0000_0000_0000_0000;

let last = 0;

interface FiberRoot {
  readonly pendingLanes: number;
}

function isFiberRoot(value: unknown): value is FiberRoot {
  return value instanceof Object && "pendingLanes" in value;
}

function fiberRootOf(root: Root): FiberRoot {
  const internal = "_internalRoot" in root ? root._internalRoot : undefined;

  if (!isFiberRoot(internal)) {
    throw new Error("React's root has no fiber root");
  }

  return internal;
}

function claimTransitionLane(root: Root, fiberRoot: FiberRoot): number {
  let lane = 0;

  act(() => {
    startTransition(() => {
      root.render(null);
    });
    lane = fiberRoot.pendingLanes;
  });

  return lane;
}

// React keeps scheduling state in its modules across roots and tests, so a history could render in
// another order after other histories than it does alone. React reads performance.now() on the
// object it found at import, which fake timers do not replace, to slice renders and to throttle
// Suspense retries, so the clock starts an hour past the last history's. React gives each new
// transition the next of its ten transition lanes and renders the lower one first, so this claims
// lanes until the next is the first. While an async Action an earlier history left runs, React
// gives every transition that Action's lane, so the history runs after it, and the laws judge what
// the leftover Action does to it.
export function isolateReact(): () => void {
  const start = last + 3_600_000;
  const origin = Date.now();

  const now = vi.spyOn(performance, "now").mockImplementation(() => {
    last = Math.max(last, start + Date.now() - origin);

    return last;
  });

  const root = createRoot(document.createElement("div"));
  const fiberRoot = fiberRootOf(root);
  let claims = 0;

  while (claims < TRANSITION_LANES && claimTransitionLane(root, fiberRoot) !== TRANSITION_LANE_10) {
    claims += 1;
  }

  act(() => {
    root.unmount();
  });

  return () => {
    now.mockRestore();
  };
}
