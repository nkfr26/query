type Id = 0 | 1;

type Pair<T> = readonly [T, T];

type Version = 1 | 2;

type Target = "refetch" | "next";

interface Cache {
  readonly status: "empty" | "fresh" | "invalidated" | "removed";
  readonly pages: 0 | 1 | 2 | 3;
  readonly version: Version;
  readonly mixed: boolean;
}

interface Fetch {
  readonly running: boolean;
  readonly target: Target;
  readonly version: Version;
  readonly old: Pick<Cache, "pages" | "version">;
}

const noFetch: Fetch = {
  running: false,
  target: "refetch",
  version: 1,
  old: { pages: 0, version: 1 },
};

interface Caller {
  readonly phase: "idle" | "waiting" | "resuming" | "resolved";
  readonly target: Target;
  readonly replaced: boolean;
  readonly failed: boolean;
  readonly clears: 0 | 1;
  readonly outcome: "none" | "loaded" | "failed";
}

const idle: Caller = {
  phase: "idle",
  target: "next",
  replaced: false,
  failed: false,
  clears: 0,
  outcome: "none",
};

let server: Version = 1;
let clears: 0 | 1 = 0;
let cache: Cache = { status: "fresh", pages: 1, version: 1, mixed: false };
let fetch: Fetch = noFetch;
let callers: Pair<Caller> = [idle, idle];

let extraPage = false;
let pageAfterStop = false;
let missedPage = false;

function replace<T>([first, second]: Pair<T>, id: Id, item: T): Pair<T> {
  return id === 0 ? [item, second] : [first, item];
}

function mapPair<T>([first, second]: Pair<T>, update: (item: T) => T): Pair<T> {
  return [update(first), update(second)];
}

function hasNextPage(): boolean {
  return (cache.status === "fresh" || cache.status === "invalidated") && cache.pages < 3;
}

function startFetch(target: Target) {
  callers = mapPair(callers, (caller) => {
    return caller.phase === "waiting" ? { ...caller, replaced: true } : caller;
  });

  fetch = {
    running: true,
    target,
    version: server,
    old: { pages: cache.pages, version: cache.version },
  };
}

function endFetch(aborted: boolean, failed = false) {
  callers = mapPair(callers, (caller) => {
    return caller.phase === "waiting"
      ? { ...caller, phase: "resuming", replaced: caller.replaced || aborted, failed }
      : caller;
  });

  fetch = noFetch;
}

function recordOutcome(outcome: "loaded" | "failed") {
  callers = mapPair(callers, (caller) => {
    return caller.phase === "waiting" || caller.phase === "resuming"
      ? { ...caller, outcome }
      : caller;
  });
}

function resolve(id: Id, { outcome, clears: calledAt }: Caller) {
  missedPage ||= outcome === "none" && calledAt === clears && hasNextPage();
  callers = replace(callers, id, { ...idle, phase: "resolved" });
}

function loadNextPage(id: Id, caller: Caller) {
  if (caller.clears !== clears || (!fetch.running && !hasNextPage())) {
    resolve(id, caller);

    return;
  }

  if (!fetch.running) {
    const target = cache.status === "invalidated" ? "refetch" : "next";
    extraPage ||= target === "next" && caller.outcome === "loaded";
    pageAfterStop ||=
      target === "next" && (caller.outcome === "failed" || caller.clears !== clears);
    startFetch(target);
  }

  callers = replace(callers, id, {
    ...caller,
    phase: "waiting",
    target: fetch.target,
    replaced: false,
  });
}

export const fetchNextPage = (id: Id) => {
  if (callers[id].phase === "idle") {
    loadNextPage(id, { ...idle, clears });
  }
};

export const resume = (id: Id) => {
  const caller = callers[id];

  if (caller.phase !== "resuming") {
    return;
  }

  if ((caller.replaced || caller.target === "refetch") && !caller.failed) {
    loadNextPage(id, caller);
  } else {
    resolve(id, caller);
  }
};

export const answer = (succeeds: boolean) => {
  const resuming = callers.some(({ phase }) => {
    return phase === "resuming";
  });

  if (!fetch.running || resuming) {
    return;
  }

  const { target, version, old } = fetch;

  if (!succeeds) {
    recordOutcome("failed");
    endFetch(false, true);

    return;
  }

  if (target === "next") {
    cache = {
      status: "fresh",
      pages: old.pages === 1 ? 2 : 3,
      version: old.version,
      mixed: cache.mixed || old.version !== server,
    };
    recordOutcome("loaded");
    endFetch(false);

    return;
  }

  cache = {
    status: "fresh",
    pages: old.pages === 0 ? 1 : old.pages,
    version,
    mixed: old.pages > 1 && version !== server,
  };
  endFetch(false);
};

export const invalidate = (shown: boolean) => {
  if (cache.status === "removed") {
    return;
  }

  server = 2;

  if (cache.status !== "empty") {
    cache = { ...cache, status: "invalidated" };
  }

  if (shown || fetch.running) {
    startFetch("refetch");
  }
};

export const mount = () => {
  if (!fetch.running && (cache.status === "empty" || cache.status === "invalidated")) {
    startFetch("refetch");
  }
};

export const setServerData = () => {
  cache = { status: "fresh", pages: 1, version: server, mixed: false };
  endFetch(true);
};

export const receiveData = () => {
  if (fetch.running && fetch.target === "refetch") {
    cache = { status: "fresh", pages: 1, version: server, mixed: false };

    return;
  }

  server = 2;
  cache = { status: "fresh", pages: 1, version: server, mixed: false };
  endFetch(true);
};

export const updateData = () => {
  if (cache.status === "empty" || cache.version !== server) {
    return;
  }

  cache = { ...cache, status: "fresh" };
  endFetch(true);
};

export const remove = () => {
  if (cache.status !== "empty") {
    cache = { ...cache, status: "removed" };
  }

  endFetch(true);
};

export const clear = () => {
  if (clears === 1) {
    return;
  }

  clears = 1;
  cache = { status: "empty", pages: 0, version: 1, mixed: false };
  endFetch(true);
};

export const neverMixesPageVersions = () => {
  return !cache.mixed;
};

export const callsThatWaitTogetherLoadOnePage = () => {
  return !extraPage;
};

export const loadsNothingAfterAFailureOrClear = () => {
  return !pageAfterStop;
};

export const loadsThePageItWasCalledFor = () => {
  return !missedPage;
};
