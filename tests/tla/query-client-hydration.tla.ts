type Clock = 0 | 1;

type Settled = "absent" | "empty" | "failed" | "data";

type Outcome = "data" | "error" | "abort";

type Caller = "idle" | "waiting" | "ended";

let now: Clock = 0;

let settled: Settled = "absent";
let updatedAt: Clock = 0;
let invalidated = false;
let removed = false;
let fetching = false;
let observed = false;
let gcTimer = false;

let received = false;
let receivedAt: Clock = 0;
let receivedInvalidated = false;

let caller: Caller = "idle";
let callerFailure = false;
let callerDeleted = false;
let callerCleared = false;

let expectedFetch = false;
let expectedAt: Clock | "none" = "none";
let expectedStale = false;
let expectedResult: Outcome | "any" = "data";
let gaveWrongResult = false;

function scheduleGc() {
  gcTimer = !observed && !fetching;
}

function settle(next: Settled) {
  settled = next;
  invalidated = false;
  removed = false;
}

function add(next: Settled) {
  callerDeleted = caller !== "idle";
  settle(next);
}

function drop() {
  add("absent");
  gcTimer = false;
}

function endFetch(expected: Outcome, failure = false) {
  if (fetching && caller === "waiting") {
    caller = "ended";
    callerFailure = failure;
    expectedResult = expected;
  }

  fetching = false;
  expectedFetch = false;
}

function expectFromEntry(next: "data" | "any") {
  if (caller === "ended" && !callerDeleted && !callerCleared && expectedResult !== "error") {
    expectedResult = next;
  }
}

function startFetch() {
  fetching = true;
  gcTimer = false;
  expectedFetch = true;
  expectFromEntry("any");
}

function expectData(at: Clock) {
  expectedAt = at;
  expectedStale = false;
}

function write(at: Clock) {
  settle("data");
  expectFromEntry(fetching ? "any" : "data");
  updatedAt = at;
  scheduleGc();
}

function take() {
  if (!received) {
    return;
  }

  received = false;
  add("data");
  updatedAt = receivedAt;
  invalidated = receivedInvalidated;
  scheduleGc();
}

function build() {
  take();

  if (settled === "absent") {
    add("empty");
  }
}

export const tick = () => {
  now = 1;
};

export const mount = () => {
  build();
  observed = true;
  gcTimer = false;
};

export const unmount = () => {
  if (observed) {
    observed = false;
    scheduleGc();
  }
};

export const fetchForComponent = () => {
  if (observed && !fetching && !removed) {
    startFetch();
  }
};

export const query = (staleTime: Clock) => {
  if (caller !== "idle") {
    return;
  }

  build();

  if (settled === "data" && (removed || (!invalidated && now - updatedAt < staleTime))) {
    return;
  }

  caller = "waiting";

  if (!fetching) {
    startFetch();
  }
};

export const succeed = () => {
  if (fetching) {
    endFetch("data");
    write(now);
    expectData(now);
  }
};

export const fail = () => {
  if (!fetching) {
    return;
  }

  endFetch("error", true);

  if (settled !== "data") {
    settle("failed");
  }

  scheduleGc();
};

function resultOfCaller(): Outcome {
  if (callerCleared || callerDeleted) {
    return "abort";
  }

  if (callerFailure) {
    return "error";
  }

  return settled === "data" ? "data" : "abort";
}

export const resume = () => {
  if (caller !== "ended") {
    return;
  }

  const result = resultOfCaller();

  gaveWrongResult = expectedResult !== "any" && result !== expectedResult;

  caller = "idle";
  callerFailure = false;
  callerDeleted = false;
  callerCleared = false;
  expectedResult = "data";
};

export const set = () => {
  build();
  endFetch("data");
  write(now);
  expectData(now);
};

export const invalidate = () => {
  if (received) {
    receivedInvalidated = true;
    expectedStale = true;
  }

  if (settled === "absent" || removed) {
    return;
  }

  if (settled === "data") {
    invalidated = true;
    expectedStale = true;
  } else {
    settle("empty");
  }

  if (observed || fetching) {
    startFetch();
  }
};

export const remove = () => {
  take();

  if (settled === "absent") {
    return;
  }

  endFetch(observed && settled === "data" ? "data" : "abort");

  if (observed) {
    if (settled === "data") {
      settle("data");
      removed = true;
      expectedStale = false;
    }

    return;
  }

  drop();
  expectedAt = "none";
  expectedStale = false;

  if (caller === "ended") {
    expectedResult = "abort";
  }
};

export const clear = () => {
  endFetch("abort");
  received = false;
  gcTimer = false;
  callerCleared = caller !== "idle";
  expectedAt = "none";
  expectedStale = false;

  if (caller === "ended") {
    expectedResult = "abort";
  }

  if (observed) {
    settle("empty");
  } else {
    drop();
  }
};

export const hydrate = (at: Clock) => {
  if (at > now) {
    return;
  }

  if (expectedAt === "none" || expectedAt <= at) {
    expectData(at);
  }

  if (settled !== "absent") {
    if (settled !== "data" || updatedAt <= at) {
      write(at);
    }
  } else if (!received || receivedAt <= at) {
    received = true;
    receivedAt = at;
    receivedInvalidated = false;
  }
};

// A timer does not run between a promise that settles and its `await`.
export const collect = () => {
  if (gcTimer && caller !== "ended") {
    drop();
    expectedAt = "none";
    expectedStale = false;
  }
};

export const collectReceived = () => {
  if (received) {
    received = false;
    expectedAt = "none";
    expectedStale = false;
  }
};

export const holdsAnEntryOnce = () => {
  return !(received && settled !== "absent");
};

export const collectsOnlyIdleEntries = () => {
  return gcTimer === (settled !== "absent" && !observed && !fetching);
};

export const keepsTheLatestData = () => {
  if (received) {
    return receivedAt === expectedAt;
  }

  return settled === "data" ? updatedAt === expectedAt : expectedAt === "none";
};

export const staysInvalidatedUntilNewData = () => {
  return (received ? receivedInvalidated : invalidated) === expectedStale;
};

export const endsAFetchOnlyWhenAsked = () => {
  return fetching === expectedFetch;
};

export const doesNotFetchRemovedData = () => {
  return !(removed && fetching);
};

export const givesTheCallerItsResult = () => {
  return !gaveWrongResult;
};
