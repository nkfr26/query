type SettledKind = "empty" | "failed" | "data";

type Clock = 0 | 1;

type Gen = 0 | 1;

let now: Clock = 0;
let generation: Gen = 0;

let inQueries = false;
let settledKind: SettledKind = "empty";
let settledAt: Clock = 0;
let settledHasError = false;
let settledInvalidated = false;
let settledRemoved = false;
let observers: 0 | 1 = 0;
let gcArmed = false;

let fetchActive = false;
let fetchGen: Gen = 0;
let hydratedDuringCurrentFetch = false;

let staleRunPending = false;
let staleRunGen: Gen = 0;

let inReceived = false;
let recvAt: Clock = 0;
let recvInvalidated = false;
let recvGcArmed = false;

let cqWaiting = false;
let cqGen: Gen = 0;
let cqSameQuery = false;
let cqSettledChanged = false;
let cqFetchDone = false;

let gcWhileActive = false;
let dataLossWhileObserved = false;
let clearLeak = false;
let fetchWhileRemoved = false;
let resolvedWithoutData = false;
let dehydrateIncludedRemoved = false;
let hydrateOverwrittenByEarlierFetch = false;

function scheduleGc() {
  gcArmed = false;

  if (inQueries && observers === 0 && !fetchActive) {
    gcArmed = true;
  }
}

function markSettledChanged() {
  if (cqWaiting && cqSameQuery) {
    cqSettledChanged = true;
  }
}

function dropQueryRef() {
  if (cqWaiting) {
    cqSameQuery = false;
  }
}

function takeHydrationValue(): boolean {
  if (!inReceived) {
    return false;
  }

  inReceived = false;
  recvGcArmed = false;
  inQueries = true;
  dropQueryRef();
  settledKind = "data";
  settledAt = recvAt;
  settledHasError = false;
  settledInvalidated = recvInvalidated;
  settledRemoved = false;
  observers = 0;
  fetchActive = false;
  recvAt = 0;
  recvInvalidated = false;
  scheduleGc();

  return true;
}

function build() {
  if (inQueries) {
    return;
  }

  if (takeHydrationValue()) {
    return;
  }

  inQueries = true;
  dropQueryRef();
  settledKind = "empty";
  settledAt = 0;
  settledHasError = false;
  settledInvalidated = false;
  settledRemoved = false;
  observers = 0;
  fetchActive = false;
  gcArmed = false;
}

function cancelQuery(): boolean {
  const was = fetchActive;

  if (was) {
    staleRunPending = true;
    staleRunGen = fetchGen;
  }

  fetchActive = false;

  return was;
}

function doStartFetch() {
  if (settledKind === "data" && settledRemoved) {
    fetchWhileRemoved = true;
  }

  cancelQuery();
  fetchActive = true;
  fetchGen = generation;
  hydratedDuringCurrentFetch = false;
  gcArmed = false;
}

function doSetData() {
  const hadData = settledKind === "data";
  cancelQuery();

  if (cqWaiting && !fetchActive) {
    cqFetchDone = true;
  }

  settledKind = "data";
  settledAt = now;
  settledHasError = false;
  settledInvalidated = false;
  settledRemoved = false;
  markSettledChanged();

  if (hadData && observers > 0 && settledKind !== "data") {
    dataLossWhileObserved = true;
  }

  scheduleGc();
}

export const tick = () => {
  if (now >= 1) {
    return;
  }

  now = 1;
};

export const observe = () => {
  if (observers === 1) {
    return;
  }

  build();
  observers = 1;
  gcArmed = false;
};

export const unobserve = () => {
  if (!inQueries || observers === 0) {
    return;
  }

  observers = 0;
  scheduleGc();
};

export const setDirect = () => {
  build();
  doSetData();
};

export const hydrate = (at: Clock) => {
  const hasCurrentData = inQueries ? settledKind === "data" : inReceived;
  const currentAt: Clock = inQueries ? settledAt : recvAt;

  if (!hasCurrentData || currentAt < at) {
    if (inQueries) {
      const wasFetching = cancelQuery();

      if (wasFetching && cqWaiting) {
        cqFetchDone = true;
      }

      hydratedDuringCurrentFetch = false;
      settledKind = "data";
      settledAt = at;
      settledHasError = false;
      settledInvalidated = false;
      settledRemoved = false;
      markSettledChanged();
      scheduleGc();
    } else {
      inReceived = true;
      recvAt = at;
      recvInvalidated = false;
      recvGcArmed = true;
    }
  }
};

export const dehydrate = () => {
  if (!inQueries) {
    return;
  }

  const included =
    settledKind === "data" && !settledHasError && !settledInvalidated && !settledRemoved;

  if (included && settledRemoved) {
    dehydrateIncludedRemoved = true;
  }
};

export const startFetchAction = () => {
  build();

  if (fetchActive) {
    return;
  }

  if (settledKind === "data" && settledRemoved) {
    return;
  }

  doStartFetch();
};

export const finishFetchSuccess = () => {
  if (!fetchActive) {
    return;
  }

  if (hydratedDuringCurrentFetch) {
    hydrateOverwrittenByEarlierFetch = true;
  }

  fetchActive = false;
  hydratedDuringCurrentFetch = false;

  if (cqWaiting) {
    cqFetchDone = true;
  }

  settledKind = "data";
  settledAt = now;
  settledHasError = false;
  settledInvalidated = false;
  settledRemoved = false;
  markSettledChanged();
  scheduleGc();
};

export const finishFetchFail = () => {
  if (!fetchActive) {
    return;
  }

  fetchActive = false;

  if (cqWaiting) {
    cqFetchDone = true;
  }

  if (settledKind !== "data") {
    settledKind = "failed";
    settledAt = now;
  }

  settledHasError = true;
  markSettledChanged();
  scheduleGc();
};

export const staleRunFinishes = () => {
  if (!staleRunPending) {
    return;
  }

  staleRunPending = false;

  if (fetchActive && fetchGen !== generation && staleRunGen !== generation) {
    clearLeak = true;
  }
};

export const invalidate = () => {
  if (inReceived) {
    recvInvalidated = true;
  }

  if (!inQueries) {
    return;
  }

  if (settledKind === "data" && settledRemoved) {
    return;
  }

  if (settledKind === "data") {
    settledInvalidated = true;
    markSettledChanged();
  }

  if (observers > 0 || fetchActive) {
    doStartFetch();
  }
};

export const remove = () => {
  if (!inQueries && !takeHydrationValue()) {
    return;
  }

  const wasFetching = cancelQuery();

  if (wasFetching && cqWaiting) {
    cqFetchDone = true;
  }

  if (observers === 0) {
    gcArmed = false;
    inQueries = false;
    dropQueryRef();
    settledKind = "empty";
    settledAt = 0;
    settledHasError = false;
    settledInvalidated = false;
    settledRemoved = false;
  } else if (settledKind === "data") {
    settledHasError = false;
    settledInvalidated = false;
    settledRemoved = true;
    markSettledChanged();
  }
};

export const clear = () => {
  if (generation >= 1) {
    return;
  }

  generation = 1;
  inReceived = false;
  recvAt = 0;
  recvInvalidated = false;
  recvGcArmed = false;

  if (!inQueries) {
    return;
  }

  const wasFetching = cancelQuery();

  if (wasFetching && cqWaiting) {
    cqFetchDone = true;
  }

  gcArmed = false;

  if (observers === 0) {
    inQueries = false;
    dropQueryRef();
    settledKind = "empty";
    settledAt = 0;
    settledHasError = false;
    settledInvalidated = false;
    settledRemoved = false;
  } else {
    settledKind = "empty";
    settledAt = 0;
    settledHasError = false;
    settledInvalidated = false;
    settledRemoved = false;
    markSettledChanged();
  }
};

export const gcFire = () => {
  if (!gcArmed) {
    return;
  }

  if (observers > 0 || fetchActive) {
    gcWhileActive = true;
  }

  gcArmed = false;
  inQueries = false;
  dropQueryRef();
  settledKind = "empty";
  settledAt = 0;
  settledHasError = false;
  settledInvalidated = false;
  settledRemoved = false;
};

export const recvGcFire = () => {
  if (!recvGcArmed) {
    return;
  }

  recvGcArmed = false;
  inReceived = false;
  recvAt = 0;
  recvInvalidated = false;
};

export const fetchQueryStart = () => {
  if (cqWaiting) {
    return;
  }

  build();

  if (settledKind === "data" && (settledRemoved || (!settledInvalidated && now - settledAt < 1))) {
    if (!inQueries || settledKind !== "data") {
      resolvedWithoutData = true;
    }

    return;
  }

  cqWaiting = true;
  cqGen = generation;
  cqSameQuery = true;
  cqSettledChanged = false;
  cqFetchDone = false;

  if (!fetchActive) {
    doStartFetch();
  }
};

export const fetchQueryResume = () => {
  if (!cqWaiting || !cqFetchDone) {
    return;
  }

  cqWaiting = false;
  cqFetchDone = false;

  if (cqGen !== generation) {
    return;
  }

  if (!inQueries || !cqSameQuery || !cqSettledChanged || settledKind === "empty") {
    return;
  }

  if (!settledHasError && settledKind !== "data") {
    resolvedWithoutData = true;
  }
};

export const noKeyOverlap = () => {
  return !(inQueries && inReceived);
};

export const noGcWhileActive = () => {
  return !gcWhileActive && !(gcArmed && (observers > 0 || fetchActive));
};

export const noDataLossWhileObserved = () => {
  return !dataLossWhileObserved;
};

export const clearIsolation = () => {
  return !clearLeak;
};

export const noFetchWhileRemoved = () => {
  return !fetchWhileRemoved;
};

export const fetchQueryResolvesWithData = () => {
  return !resolvedWithoutData;
};

export const dehydrateExcludesRemoved = () => {
  return !dehydrateIncludedRemoved;
};

export const newerHydrateNotOverwrittenByEarlierFetch = () => {
  return !hydrateOverwrittenByEarlierFetch;
};
