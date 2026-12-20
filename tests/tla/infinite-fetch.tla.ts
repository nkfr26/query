type Target = "refetch" | "next";

type SettledKind = "empty" | "failed" | "data";

type Ver = 1 | 2;

let serverVer: Ver = 1;
let generation: 0 | 1 = 0;
let invalidates: 0 | 1 = 0;
let hydrated = false;

let settledKind: SettledKind = "data";
let page1Ver: 0 | 1 | 2 = 1;
let page2Ver: 0 | 1 | 2 = 0;
let settledAt: 0 | 1 | 2 = 0;
let settledHasError = false;
let settledInvalidated = false;
let settledRemoved = false;
const observers: 0 | 1 = 1;

let fetchActive = false;
let fetchTarget: Target = "refetch";
let fetchTargetPageCount: 1 | 2 = 1;
let fetchStep: 0 | 1 | 2 = 0;
let fetchBuiltP1: 0 | 1 | 2 = 0;
let fetchBuiltP2: 0 | 1 | 2 = 0;

let fnpActive = false;
let fnpClears: 0 | 1 = 0;
let fnpStartedTarget: Target = "next";
let fnpStartedAborted = false;
let fnpPromiseResolved = false;
let fnpDepth: 0 | 1 | 2 | 3 = 0;

let mixedVersionsInCache = false;
let fnpRetriedFailedRefetch = false;
let fnpExceededBound = false;

function hasNextPage(): boolean {
  return settledKind === "data" && page1Ver !== 0 && page2Ver === 0;
}

function startFetch(target: Target) {
  if (fetchActive && fnpActive) {
    fnpStartedAborted = true;
  }

  fetchActive = true;
  fetchTarget = target;

  if (target === "next" && settledKind === "data" && page1Ver !== 0) {
    fetchTargetPageCount = 2;
    fetchStep = 1;
    fetchBuiltP1 = page1Ver;
  } else {
    fetchTargetPageCount = settledKind === "data" && page2Ver !== 0 ? 2 : 1;
    fetchStep = 0;
    fetchBuiltP1 = 0;
  }

  fetchBuiltP2 = 0;
}

function cancelFetch() {
  if (fetchActive && fnpActive) {
    fnpStartedAborted = true;
    fnpPromiseResolved = true;
  }

  fetchActive = false;
}

export const invalidateWithNewServerVer = () => {
  if (invalidates >= 1 || (settledKind === "data" && settledRemoved)) {
    return;
  }

  invalidates = 1;
  serverVer = 2;

  if (settledKind === "data") {
    settledInvalidated = true;
  }

  if (observers > 0 || fetchActive) {
    startFetch("refetch");
  }
};

export const callFetchNextPage = () => {
  if (fnpActive) {
    return;
  }

  if (!fetchActive && (settledKind !== "data" || settledRemoved || !hasNextPage())) {
    return;
  }

  const refetchFirst = settledKind === "data" && settledInvalidated;
  const target: Target = refetchFirst ? "refetch" : "next";

  if (!fetchActive) {
    startFetch(target);
  }

  fnpActive = true;
  fnpClears = generation;
  fnpStartedTarget = fetchTarget;
  fnpStartedAborted = false;
  fnpPromiseResolved = false;
  fnpDepth = 1;
};

export const resumeFetchNextPage = () => {
  if (!fnpActive || !fnpPromiseResolved) {
    return;
  }

  const shouldRecurse = (fnpStartedAborted || fnpStartedTarget === "refetch") && !settledHasError;

  if (!shouldRecurse) {
    fnpActive = false;
    fnpPromiseResolved = false;
    fnpDepth = 0;

    return;
  }

  if (settledHasError) {
    fnpRetriedFailedRefetch = true;
  }

  if (
    generation !== fnpClears ||
    (!fetchActive && (settledKind !== "data" || settledRemoved || !hasNextPage()))
  ) {
    fnpActive = false;
    fnpPromiseResolved = false;
    fnpDepth = 0;

    return;
  }

  if (fnpDepth >= 3) {
    fnpExceededBound = true;
    fnpActive = false;

    return;
  }

  const refetchFirst = settledKind === "data" && settledInvalidated;
  const target: Target = refetchFirst ? "refetch" : "next";

  if (!fetchActive) {
    startFetch(target);
  }

  fnpStartedTarget = fetchTarget;
  fnpStartedAborted = false;
  fnpPromiseResolved = false;
  fnpDepth = fnpDepth === 1 ? 2 : 3;
};

export const fetchStepPage = () => {
  if (!fetchActive) {
    return;
  }

  if (fetchStep === 0) {
    fetchBuiltP1 = serverVer;
    fetchStep = 1;
  } else if (fetchStep === 1 && fetchTargetPageCount === 2) {
    fetchBuiltP2 = serverVer;
    fetchStep = 2;
  }
};

export const finishFetchSuccess = () => {
  if (!fetchActive) {
    return;
  }

  const ready =
    (fetchTargetPageCount === 1 && fetchStep === 1) ||
    (fetchTargetPageCount === 2 && fetchStep === 2);

  if (!ready) {
    return;
  }

  const p1 = fetchBuiltP1;
  const p2 = fetchBuiltP2;
  fetchActive = false;

  if (fnpActive) {
    fnpPromiseResolved = true;
  }

  settledKind = "data";
  page1Ver = p1;
  page2Ver = p2;
  settledAt = 1;
  settledHasError = false;
  settledInvalidated = false;
  settledRemoved = false;

  if (p1 !== 0 && p2 !== 0 && p1 !== p2) {
    mixedVersionsInCache = true;
  }
};

export const finishFetchFail = () => {
  if (!fetchActive) {
    return;
  }

  fetchActive = false;

  if (fnpActive) {
    fnpPromiseResolved = true;
  }

  if (settledKind !== "data") {
    settledKind = "failed";
  }

  settledHasError = true;
};

export const invalidate = () => {
  if (invalidates >= 1 || (settledKind === "data" && settledRemoved)) {
    return;
  }

  invalidates = 1;

  if (settledKind === "data") {
    settledInvalidated = true;
  }

  if (observers > 0 || fetchActive) {
    startFetch("refetch");
  }
};

export const hydrateV2 = () => {
  if (hydrated) {
    return;
  }

  hydrated = true;
  serverVer = 2;

  if (settledKind !== "data" || settledAt < 2) {
    cancelFetch();
    settledKind = "data";
    page1Ver = 2;
    page2Ver = 0;
    settledAt = 2;
    settledHasError = false;
    settledInvalidated = false;
    settledRemoved = false;
  }
};

export const remove = () => {
  cancelFetch();

  if (settledKind === "data") {
    settledHasError = false;
    settledInvalidated = false;
    settledRemoved = true;
  }
};

export const clear = () => {
  if (generation >= 1) {
    return;
  }

  generation = 1;
  serverVer = 2;
  cancelFetch();
  settledKind = "empty";
  page1Ver = 0;
  page2Ver = 0;
  settledHasError = false;
  settledInvalidated = false;
  settledRemoved = false;
};

export const noMixedPageVersions = () => {
  return !mixedVersionsInCache;
};

export const fetchNextPageBounded = () => {
  return !fnpExceededBound && !fnpRetriedFailedRefetch;
};
