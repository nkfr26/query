type Phase = "shell" | "streaming" | "ended";

type Data = "none" | "a at 0" | "b at 0" | "a at 1" | "b at 1";

interface Chunk {
  readonly shows: Data;
  readonly hasSafePoint: boolean;
}

let clock: 0 | 1 = 0;
let server: Data = "none";
let sent: Data = "none";
let browser: Data = "none";

let written: readonly Chunk[] = [];
let shell: readonly Data[] = [];
let phase: Phase = "shell";
let timer = false;

let sentTwice = false;
let shownWithoutData = false;

function timeOf(data: Data): 0 | 1 {
  return data === "a at 1" || data === "b at 1" ? 1 : 0;
}

function send() {
  if (server === "none" || sent === server) {
    return;
  }

  if (browser === server) {
    sentTwice = true;
  }

  sent = server;

  if (browser === "none" || timeOf(browser) <= timeOf(server)) {
    browser = server;
  }
}

function pass(shows: Data) {
  if (shows !== "none" && shows === server && shows !== browser) {
    shownWithoutData = true;
  }
}

function emitShell() {
  send();

  for (const shows of shell) {
    pass(shows);
  }

  shell = [];
}

export const tick = () => {
  if (phase !== "ended") {
    clock = 1;
  }
};

export const write = (value: "a" | "b") => {
  if (phase !== "ended") {
    server = clock === 0 ? `${value} at 0` : `${value} at 1`;
  }
};

export const drop = () => {
  if (phase !== "ended") {
    server = "none";
  }
};

// React starts a flush where a script may go. Only a later chunk of it can start inside a tag.
export const flushReact = (chunks: 1 | 2, secondHasSafePoint: boolean) => {
  if (phase === "ended" || written.length > 1) {
    return;
  }

  const first: Chunk = { shows: server, hasSafePoint: true };
  const second: Chunk = { shows: "none", hasSafePoint: secondHasSafePoint };
  written = chunks === 1 ? [...written, first] : [...written, first, second];
};

export const transform = () => {
  const [chunk, ...rest] = written;

  if (phase === "ended" || chunk === undefined || shell.length === 2) {
    return;
  }

  written = rest;

  if (phase === "shell") {
    shell = [...shell, chunk.shows];
    timer = true;

    return;
  }

  if (chunk.hasSafePoint) {
    send();
  }

  pass(chunk.shows);
};

export const fireTimer = () => {
  if (timer) {
    timer = false;
    emitShell();
    phase = "streaming";
  }
};

export const close = () => {
  if (phase === "ended" || written.length > 0) {
    return;
  }

  timer = false;

  if (phase === "shell") {
    emitShell();
  }

  phase = "ended";
};

export const cancel = () => {
  written = [];
  shell = [];
  timer = false;
  phase = "ended";
};

export const sendsNothingTwice = () => {
  return !sentTwice;
};

export const dataArrivesBeforeItsHtml = () => {
  return !shownWithoutData;
};

export const leavesNoTimer = () => {
  return phase !== "ended" || !timer;
};
