type Id = 0 | 1;

type Pair<T> = readonly [T, T];

type Phase = "idle" | "running" | "refetching" | "succeeded" | "failed";

type View = "unmounted" | "fallback" | "content";

interface Mutation {
  readonly phase: Phase;
  readonly clears: 0 | 1;
  readonly held: boolean;
}

interface Component {
  readonly view: View;
  readonly confirmed: Pair<boolean>;
  readonly received: Pair<boolean>;
  readonly shown: Pair<boolean>;
}

const none: Pair<boolean> = [false, false];

let server: Pair<boolean> = none;
let cached = true;
let cache: Pair<boolean> = none;
let clears: 0 | 1 = 0;

let mutations: Pair<Mutation> = [
  { phase: "idle", clears: 0, held: false },
  { phase: "idle", clears: 0, held: false },
];

let components: Pair<Component> = [
  { view: "content", confirmed: none, received: none, shown: none },
  { view: "unmounted", confirmed: none, received: none, shown: none },
];

let lostChange = false;
let missedPrediction = false;

function replace<T>([first, second]: Pair<T>, id: Id, item: T): Pair<T> {
  return id === 0 ? [item, second] : [first, item];
}

function mapPair<T>([first, second]: Pair<T>, update: (item: T) => T): Pair<T> {
  return [update(first), update(second)];
}

function isPredicted(component: Component, id: Id): boolean {
  const { clears: startedAt, held } = mutations[id];

  return (component.received[id] && startedAt === clears) || held;
}

function timesApplied(component: Component, id: Id): 0 | 1 | 2 {
  const confirmed = component.confirmed[id];
  const predicted = isPredicted(component, id);

  if (confirmed && predicted) {
    return 2;
  }

  return confirmed || predicted ? 1 : 0;
}

function changesOf(component: Component): Pair<boolean> {
  return component.view === "content"
    ? [timesApplied(component, 0) > 0, timesApplied(component, 1) > 0]
    : none;
}

function isLost(before: Component, shown: Pair<boolean>, id: Id): boolean {
  return before.shown[id] && !shown[id] && mutations[id].phase !== "failed";
}

function isMissed(component: Component, shown: Pair<boolean>, id: Id): boolean {
  return component.view === "content" && mutations[id].held && !shown[id];
}

function commit(next: Pair<Component>) {
  components = mapPair(next, (component) => {
    const shown = changesOf(component);

    if (isLost(component, shown, 0) || isLost(component, shown, 1)) {
      lostChange = true;
    }

    if (isMissed(component, shown, 0) || isMissed(component, shown, 1)) {
      missedPrediction = true;
    }

    return { ...component, shown };
  });
}

function isActive({ phase }: Mutation): boolean {
  return phase === "running" || phase === "refetching";
}

function showContent(id: Id) {
  commit(replace(components, id, { ...components[id], view: "content", confirmed: cache }));

  const component = components[id];

  const received: Pair<boolean> = [
    component.received[0] || mutations[0].held,
    component.received[1] || mutations[1].held,
  ];

  commit(replace(components, id, { ...component, received }));
}

export const mutate = (id: Id) => {
  if (mutations[id].phase !== "idle") {
    return;
  }

  mutations = replace(mutations, id, { phase: "running", clears, held: true });

  commit(
    mapPair(components, (component) => {
      return component.view === "content"
        ? { ...component, received: replace(component.received, id, true) }
        : component;
    })
  );
};

function receiveData() {
  cached = true;
  cache = server;

  mutations = mapPair(mutations, (mutation) => {
    return mutation.phase === "refetching" ? { ...mutation, held: false } : mutation;
  });
}

export const succeed = (id: Id, updates: boolean) => {
  const mutation = mutations[id];

  if (mutation.phase !== "running") {
    return;
  }

  server = replace(server, id, true);

  if (mutation.clears !== clears) {
    mutations = replace(mutations, id, { ...mutation, phase: "succeeded" });

    return;
  }

  mutations = replace(mutations, id, { ...mutation, phase: "refetching" });

  if (updates && cached) {
    receiveData();
  }

  commit(components);
};

export const fail = (id: Id) => {
  const mutation = mutations[id];

  if (mutation.phase !== "running") {
    return;
  }

  mutations = replace(mutations, id, { ...mutation, phase: "failed", held: false });
};

export const finishRefetches = (id: Id) => {
  const mutation = mutations[id];

  if (mutation.phase !== "refetching" || mutation.held) {
    return;
  }

  mutations = replace(mutations, id, { ...mutation, phase: "succeeded" });
};

// React commits the revert of the predictions together with the updates queued in transitions, and
// only once every Action has ended. A call that waited in the queue of useActionState can show newer
// data before that revert.
export const commitEndedActions = () => {
  if (mutations.some(isActive)) {
    return;
  }

  commit(
    mapPair(components, (component) => {
      return {
        ...component,
        confirmed: component.view === "content" ? cache : none,
        received: none,
      };
    })
  );
};

export const clear = () => {
  if (clears === 1) {
    return;
  }

  clears = 1;
  cached = false;
  cache = none;

  mutations = mapPair(mutations, (mutation) => {
    return { ...mutation, held: false };
  });

  components = mapPair(components, (component) => {
    return component.view === "content"
      ? { ...component, view: "fallback", confirmed: none, shown: none }
      : component;
  });
};

export const refetch = () => {
  if (
    cached &&
    !mutations.some(({ phase, held }) => {
      return phase === "refetching" && held;
    })
  ) {
    return;
  }

  receiveData();
};

export const mountSecond = () => {
  if (components[1].view !== "unmounted") {
    return;
  }

  if (cached) {
    showContent(1);
  } else {
    components = replace(components, 1, { ...components[1], view: "fallback" });
  }
};

export const reveal = (id: Id) => {
  if (components[id].view !== "fallback" || !cached) {
    return;
  }

  showContent(id);
};

export const appliesEachChangeOnce = () => {
  return components.every((component) => {
    return (
      component.view !== "content" ||
      (timesApplied(component, 0) < 2 && timesApplied(component, 1) < 2)
    );
  });
};

export const showsRunningPredictions = () => {
  return !missedPrediction;
};

export const keepsShownChanges = () => {
  return !lostChange;
};

export const convergesAfterActions = () => {
  return (
    mutations.some(isActive) ||
    components.every((component) => {
      const changes = changesOf(component);

      return (
        component.view !== "content" ||
        component.received[0] ||
        component.received[1] ||
        (changes[0] === cache[0] && changes[1] === cache[1])
      );
    })
  );
};
