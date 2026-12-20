import { gcDelay } from "../../src/core/query-client.ts";

type DelayKind = "neg" | "zero" | "small" | "normal" | "max" | "overflow" | "nan" | "inf";

const DELAY_INPUTS: Record<DelayKind, number> = {
  neg: -100,
  zero: 0,
  small: 500,
  normal: 5000,
  max: 2_147_483_647,
  overflow: 2_147_483_648,
  nan: Number.NaN,
  inf: Number.POSITIVE_INFINITY,
};

let delay: number | undefined = 1000;
let isInf = false;

export const testGcDelay = (kind: DelayKind) => {
  isInf = kind === "inf";
  delay = gcDelay(DELAY_INPUTS[kind]);
};

export const gcDelayBounds = () => {
  return isInf
    ? delay === undefined
    : delay !== undefined && delay >= 1000 && delay <= 2_147_483_647;
};
