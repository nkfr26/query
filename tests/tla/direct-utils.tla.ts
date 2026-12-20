import { replaceEqualDeep } from "../../src/core/utils.ts";

type Proto = "object" | "null";

type LeafKind = "pos0" | "neg0" | "one" | "nan";

interface Box {
  k: number;
}

let protoMatches = true;
let valueMatches = true;
let reusedWhenEqual = true;

function leafValue(leaf: LeafKind): number {
  if (leaf === "pos0") {
    return 0;
  }

  if (leaf === "neg0") {
    return -0;
  }

  if (leaf === "one") {
    return 1;
  }

  return Number.NaN;
}

function makeObject(proto: Proto, value: number): Box {
  const object: Box = { k: value };

  if (proto === "null") {
    Object.setPrototypeOf(object, null);
  }

  return object;
}

export const runReplace = (aProto: Proto, bProto: Proto, aLeaf: LeafKind, bLeaf: LeafKind) => {
  const aVal = leafValue(aLeaf);
  const bVal = leafValue(bLeaf);
  const a = makeObject(aProto, aVal);
  const b = makeObject(bProto, bVal);
  const result = replaceEqualDeep(a, b);

  protoMatches = Object.getPrototypeOf(result) === Object.getPrototypeOf(b);
  valueMatches = Object.is(result.k, b.k);
  reusedWhenEqual = aProto === bProto && aLeaf === bLeaf ? result === a : result !== a;
};

export const prototypePreserved = () => {
  return protoMatches;
};

export const valuePreserved = () => {
  return valueMatches;
};

export const structuralSharingExact = () => {
  return reusedWhenEqual;
};
