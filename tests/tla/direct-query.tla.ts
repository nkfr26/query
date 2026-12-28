import {
  DATA_REMOVED,
  isRemoved,
  SETTLED_DATA,
  SETTLED_EMPTY,
  SETTLED_FAILED,
} from "../../src/core/query.ts";
import type { Settled } from "../../src/core/query.ts";

let kind: 0 | 1 | 2 = 0;
let removed = false;

export const setState = (nextKind: 0 | 1 | 2, nextRemoved: boolean) => {
  kind = nextKind;
  removed = nextRemoved;
};

export const removedOnlyOnData = () => {
  let settled: Settled<number>;

  if (kind === SETTLED_DATA) {
    settled = removed
      ? { kind_: SETTLED_DATA, data_: 1, dataUpdatedAt_: 0, dataStatus_: DATA_REMOVED }
      : { kind_: SETTLED_DATA, data_: 1, dataUpdatedAt_: 0 };
  } else if (kind === SETTLED_FAILED) {
    settled = { kind_: SETTLED_FAILED, error_: "e", errorUpdatedAt_: 0 };
  } else {
    settled = { kind_: SETTLED_EMPTY };
  }

  return isRemoved(settled) === (kind === SETTLED_DATA && removed);
};
