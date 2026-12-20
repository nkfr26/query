type MutPhase = "idle" | "running_fn" | "awaiting_b" | "done";

type Order = "AB" | "BA";

let cacheA = 0;
let cacheB = 0;
let clears: 0 | 1 = 0;

let mPhase: MutPhase = "idle";
let mClears: 0 | 1 = 0;
let mHeld = false;
let mKeysSet = false;
let mKeysHasA = true;

let order: Order = "AB";
let state0Key: "A" | "B" = "A";
let state0Val = 0;
let state1Key: "A" | "B" = "B";
let state1Val = 0;

let pendingStateUpdate = false;

let optLayerA = false;
let optLayerClears: 0 | 1 = 0;

let renderedConfirmedA = 0;
let renderedDataA = 0;

let doubleAppliedOnMounted = false;
let doubleAppliedOnNewMount = false;

function heldHasA(): boolean {
  if (!mHeld) {
    return false;
  }

  if (mKeysSet && !mKeysHasA) {
    return false;
  }

  return true;
}

function computeRender() {
  let confirmedA = cacheA;

  if (state0Key === "A") {
    confirmedA = state0Val;
  } else if (state1Key === "A") {
    confirmedA = state1Val;
  }

  const inReceived = optLayerA && optLayerClears === clears;
  const inArriving = !inReceived && heldHasA();
  const applyM1 = inReceived || inArriving;

  renderedConfirmedA = confirmedA;
  renderedDataA = applyM1 ? confirmedA + 1 : confirmedA;

  if (renderedDataA > 1) {
    doubleAppliedOnMounted = true;
  }
}

export const startMutation = () => {
  if (mPhase !== "idle") {
    return;
  }

  mPhase = "running_fn";
  mClears = clears;
  mHeld = true;
  mKeysSet = false;
  mKeysHasA = true;
  optLayerA = true;
  optLayerClears = clears;
  computeRender();
};

export const mutationFnSucceeds = () => {
  if (mPhase !== "running_fn") {
    return;
  }

  if (clears !== mClears) {
    mPhase = "done";
    mHeld = false;
    optLayerA = false;
    computeRender();

    return;
  }

  cacheA = 1;
  pendingStateUpdate = true;
  mKeysSet = true;
  mKeysHasA = false;
  mPhase = "awaiting_b";
  computeRender();
};

export const reorderEntriesUrgent = () => {
  if (order === "BA") {
    return;
  }

  order = "BA";
  computeRender();
};

export const mountNewComponentOnA = () => {
  const newCompDataA = heldHasA() ? cacheA + 1 : cacheA;

  if (newCompDataA > 1) {
    doubleAppliedOnNewMount = true;
  }
};

export const finishRefetchB = () => {
  if (mPhase !== "awaiting_b") {
    return;
  }

  cacheB = 1;
  mHeld = false;
  mPhase = "done";
  optLayerA = false;

  if (pendingStateUpdate) {
    state0Key = order === "AB" ? "A" : "B";
    state0Val = state0Key === "A" ? cacheA : cacheB;
    state1Key = order === "AB" ? "B" : "A";
    state1Val = state1Key === "A" ? cacheA : cacheB;
    pendingStateUpdate = false;
  }

  computeRender();
};

export const clear = () => {
  if (clears >= 1) {
    return;
  }

  clears = 1;
  mHeld = false;
  cacheA = 0;
  cacheB = 0;
  state0Val = 0;
  state1Val = 0;
  pendingStateUpdate = false;
  computeRender();
};

export const noDoubleApplyMounted = () => {
  return !doubleAppliedOnMounted;
};

export const noDoubleApplyNewMount = () => {
  return !doubleAppliedOnNewMount;
};

export const convergesAfterDone = () => {
  return mPhase !== "done" || (renderedDataA === cacheA && renderedConfirmedA === cacheA);
};
