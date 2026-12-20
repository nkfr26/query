type Phase = "unmounted" | "rendered" | "mounted";

type DeliveredState = 0 | 1 | 2;

const DELIVERED_IDLE: DeliveredState = 0;
const DELIVERED_PENDING_IDLE: DeliveredState = 1;
const DELIVERED_ACTIVE: DeliveredState = 2;

let q1Fetching = false;
let q2Fetching = false;
let clears: 0 | 1 | 2 = 0;

let phase: Phase = "unmounted";
let renderedValue = false;
let renderedClears: 0 | 1 | 2 = 0;

let actionActive = false;
let displayed = false;
let hasTransitionUpdate = false;
let transitionVal = false;

let obsRegistered = false;
let obsState: DeliveredState = DELIVERED_IDLE;

let mqQueued = false;
let mqCleared = false;

let prematureUrgentFalseDuringAction = false;
let missedUrgentTrueDuringAction = false;
let staleDisplayedAfterSettle = false;

function actualFetching(): boolean {
  return q1Fetching || q2Fetching;
}

function deliveredState(fetching: boolean, urgent: boolean): DeliveredState {
  if (fetching) {
    return DELIVERED_ACTIVE;
  }

  return urgent ? DELIVERED_IDLE : DELIVERED_PENDING_IDLE;
}

function enqueueNotify(cleared: boolean) {
  if (!obsRegistered) {
    return;
  }

  if (mqQueued) {
    mqCleared = cleared || mqCleared;
  } else {
    mqQueued = true;
    mqCleared = cleared;
  }
}

function deliverToReact(next: boolean, urgent: boolean) {
  if (actionActive && clears === 0 && displayed && !next && urgent) {
    prematureUrgentFalseDuringAction = true;
  }

  if (urgent) {
    displayed = next;
    hasTransitionUpdate = false;
  } else if (actionActive) {
    hasTransitionUpdate = true;
    transitionVal = next;
  } else {
    displayed = next;
  }
}

export const startAction = () => {
  if (actionActive) {
    return;
  }

  actionActive = true;
};

export const endAction = () => {
  if (!actionActive) {
    return;
  }

  actionActive = false;

  if (hasTransitionUpdate) {
    displayed = transitionVal;
    hasTransitionUpdate = false;
  }

  if (!mqQueued && phase === "mounted" && displayed !== actualFetching()) {
    staleDisplayedAfterSettle = true;
  }
};

export const renderHook = () => {
  if (phase !== "unmounted") {
    return;
  }

  phase = "rendered";
  renderedValue = actualFetching();
  renderedClears = clears;
  displayed = renderedValue;
};

export const mountEffect = () => {
  if (phase !== "rendered") {
    return;
  }

  phase = "mounted";
  const value = actualFetching();
  const urgent = value === renderedValue || value || renderedClears !== clears;
  obsRegistered = true;
  obsState = deliveredState(value, urgent);

  if (value !== renderedValue) {
    deliverToReact(value, urgent);
  }
};

export const startFetch1 = () => {
  if (q1Fetching) {
    return;
  }

  q1Fetching = true;
  enqueueNotify(false);
};

export const startFetch2 = () => {
  if (q2Fetching) {
    return;
  }

  q2Fetching = true;
  enqueueNotify(false);
};

export const endFetch1Normal = () => {
  if (!q1Fetching) {
    return;
  }

  q1Fetching = false;
  enqueueNotify(false);
};

export const endFetch2Normal = () => {
  if (!q2Fetching) {
    return;
  }

  q2Fetching = false;
  enqueueNotify(false);
};

export const clear = () => {
  if (clears >= 2) {
    return;
  }

  clears = clears === 0 ? 1 : 2;
  const hadFetch = q1Fetching || q2Fetching;
  q1Fetching = false;
  q2Fetching = false;

  if (hadFetch) {
    enqueueNotify(true);
  }
};

export const flushMicrotask = () => {
  if (!mqQueued) {
    return;
  }

  const cleared = mqCleared;
  mqQueued = false;
  mqCleared = false;

  if (!obsRegistered) {
    return;
  }

  const next = actualFetching();
  const urgent = next || cleared;
  const delivery = deliveredState(next, urgent);

  if (delivery !== obsState && (urgent || obsState === DELIVERED_ACTIVE)) {
    obsState = delivery;
    deliverToReact(next, urgent);
  }

  if (!actionActive && phase === "mounted" && displayed !== actualFetching()) {
    staleDisplayedAfterSettle = true;
  }

  if (actionActive && phase === "mounted" && actualFetching() && !displayed) {
    missedUrgentTrueDuringAction = true;
  }
};

export const noPrematureUrgentFalseDuringAction = () => {
  return !prematureUrgentFalseDuringAction;
};

export const urgentTrueVisibleDuringAction = () => {
  return !missedUrgentTrueDuringAction;
};

export const convergesWhenIdle = () => {
  return (
    !staleDisplayedAfterSettle &&
    (phase !== "mounted" || mqQueued || actionActive || displayed === actualFetching())
  );
};
