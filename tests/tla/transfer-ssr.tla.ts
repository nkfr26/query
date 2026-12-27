type StreamPhase = "shell" | "in_flush" | "between" | "closed" | "cancelled";

type Clock = 0 | 1;

type Val = 0 | 1 | 2;

let serverClock: Clock = 0;

let serverHasData = false;
let serverVal: Val = 0;
let serverAt: Clock = 0;

let phase: StreamPhase = "shell";
let timerArmed = false;
let shellHasChunk = false;
let sentHasKey = false;
let sentVal: Val = 0;
let sentAt: Clock = 0;

let scriptCount: 0 | 1 | 2 = 0;
let lastSentVal: Val = 0;
let lastSentAt: Clock = 0;

let duplicateSend = false;
let missedSend = false;

function takeScript() {
  if (!serverHasData) {
    return;
  }

  if (sentHasKey && sentVal === serverVal && sentAt === serverAt) {
    return;
  }

  if (scriptCount > 0 && lastSentVal === serverVal && lastSentAt === serverAt) {
    duplicateSend = true;
  }

  sentHasKey = true;
  sentVal = serverVal;
  sentAt = serverAt;
  lastSentVal = serverVal;
  lastSentAt = serverAt;

  if (scriptCount < 2) {
    scriptCount = scriptCount === 0 ? 1 : 2;
  }
}

function flushBeforeHtml() {
  takeScript();

  if (
    serverHasData &&
    (scriptCount === 0 || lastSentVal !== serverVal || lastSentAt !== serverAt)
  ) {
    missedSend = true;
  }
}

export const tickServerClock = () => {
  if (serverClock >= 1) {
    return;
  }

  serverClock = 1;
};

export const serverWrite = (val: 1 | 2) => {
  if (phase === "closed" || phase === "cancelled") {
    return;
  }

  if (serverHasData && serverVal === val) {
    return;
  }

  serverHasData = true;
  serverVal = val;
  serverAt = serverClock;
};

export const transformChunk = (hasSafePoint: boolean) => {
  if (phase === "closed" || phase === "cancelled") {
    return;
  }

  timerArmed = false;

  if (phase === "shell") {
    shellHasChunk = true;
    timerArmed = true;

    return;
  }

  if (phase === "in_flush") {
    timerArmed = true;

    return;
  }

  if (hasSafePoint) {
    flushBeforeHtml();
    phase = "in_flush";
  }

  timerArmed = true;
};

export const timerFire = () => {
  if (!timerArmed) {
    return;
  }

  timerArmed = false;

  if (phase === "shell") {
    if (shellHasChunk) {
      flushBeforeHtml();
    }

    phase = "between";
  } else if (phase === "in_flush" || phase === "between") {
    phase = "between";
  }
};

export const flushStream = () => {
  if (phase === "closed" || phase === "cancelled") {
    return;
  }

  timerArmed = false;

  if (phase === "shell" && shellHasChunk) {
    flushBeforeHtml();
  }

  phase = "closed";
};

export const cancelStream = () => {
  if (phase === "closed" || phase === "cancelled") {
    return;
  }

  timerArmed = false;
  phase = "cancelled";
};

export const noDuplicateSend = () => {
  return !duplicateSend;
};

export const laterDataIsSentBeforeItsHtml = () => {
  return !missedSend;
};

export const noTimerAfterCloseOrCancel = () => {
  return (phase !== "cancelled" && phase !== "closed") || !timerArmed;
};
