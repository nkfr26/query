type Entry = 0 | 1;

type Scope = "first" | "all";

type View = "unmounted" | "rendered" | "subscribed";

type Delivered = "active" | "held idle" | "idle";

type Notice = "none" | "changed" | "cleared";

let fetching: readonly [boolean, boolean] = [false, false];
let inAction = false;

let view: View = "unmounted";
let scope: Scope = "first";
let isClient = false;
let value = false;
let endPending = false;
let heldByAction = false;
let clearedSinceRender = false;

let delivered: Delivered = "idle";
let notice: Notice = "none";

let stoppedByClear = false;
let droppedEarly = false;

function covers(entry: Entry): boolean {
  return entry === 0 || scope === "all";
}

function isFetching(): boolean {
  return fetching[0] || (scope === "all" && fetching[1]);
}

function isShown(): boolean {
  return isClient && value;
}

function setFetching(entry: Entry, next: boolean) {
  fetching = entry === 0 ? [next, fetching[1]] : [fetching[0], next];

  if (view === "subscribed" && covers(entry) && notice === "none") {
    notice = "changed";
  }
}

function deliveredState(next: boolean, urgent: boolean): Delivered {
  if (next) {
    return "active";
  }

  return urgent ? "idle" : "held idle";
}

function deliver(next: boolean, urgent: boolean) {
  if (urgent) {
    if (inAction && isShown() && !next && !stoppedByClear && !clearedSinceRender) {
      droppedEarly = true;
    }

    value = next;
    endPending = false;
    heldByAction = false;
  } else {
    endPending = true;
    heldByAction = inAction;
  }
}

function render(next: Scope, hydrates: boolean) {
  view = "rendered";
  scope = next;
  isClient = !hydrates;
  value = !hydrates && isFetching();
  endPending = false;
  heldByAction = false;
  notice = "none";
  clearedSinceRender = false;
  stoppedByClear = false;
}

export const startAction = () => {
  inAction = true;
};

export const endAction = () => {
  inAction = false;
};

// React holds a transition that starts during an Action until every Action has ended.
export const commitTransition = () => {
  if (!endPending || (inAction && heldByAction)) {
    return;
  }

  value = false;
  endPending = false;
  heldByAction = false;
};

export const hydrate = (next: Scope) => {
  if (view === "unmounted") {
    render(next, true);
  }
};

export const mount = (next: Scope) => {
  if (view === "unmounted") {
    render(next, false);
  }
};

export const switchScope = () => {
  if (view === "subscribed") {
    render(scope === "first" ? "all" : "first", false);
  }
};

export const unmount = () => {
  if (view === "subscribed") {
    render("first", true);
    view = "unmounted";
    value = false;
  }
};

export const subscribe = () => {
  if (view !== "rendered") {
    return;
  }

  const next = isFetching();
  const shown = isShown();
  const urgent = next === shown || next || clearedSinceRender;
  view = "subscribed";
  isClient = true;
  delivered = deliveredState(next, urgent);

  if (next !== shown) {
    deliver(next, urgent);
  }

  clearedSinceRender = false;
  stoppedByClear &&= !next;
};

export const startFetch = (entry: Entry) => {
  if (!fetching[entry]) {
    setFetching(entry, true);
  }
};

export const endFetch = (entry: Entry) => {
  if (fetching[entry]) {
    setFetching(entry, false);
  }
};

export const clear = () => {
  clearedSinceRender = view === "rendered";

  if (view !== "unmounted" && isFetching()) {
    stoppedByClear = true;
    notice = view === "subscribed" ? "cleared" : "none";
  }

  fetching = [false, false];
};

export const deliverNotice = () => {
  if (notice === "none") {
    return;
  }

  const next = isFetching();
  const urgent = next || notice === "cleared";
  const state = deliveredState(next, urgent);

  if (state !== delivered && (urgent || delivered === "active")) {
    delivered = state;
    deliver(next, urgent);
  }

  notice = "none";
  stoppedByClear &&= !next;
};

function isDelivered(): boolean {
  return view === "subscribed" && notice === "none";
}

export const showsRunningFetches = () => {
  return !isDelivered() || !isFetching() || isShown();
};

export const holdsNormalEndsDuringActions = () => {
  return !droppedEarly;
};

export const clearTurnsFalseAtOnce = () => {
  return !isDelivered() || !stoppedByClear || !isShown();
};

export const convergesAfterActions = () => {
  return !isDelivered() || inAction || endPending || isShown() === isFetching();
};
