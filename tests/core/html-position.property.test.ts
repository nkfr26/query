import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { trackHtml } from "../../src/core/html-position.ts";
import { INJECTED_SCRIPT, parseHtml } from "../support/html-oracle.ts";
import { reactBody, reactDocument, ROOT_PREFIX, ROOT_SUFFIX } from "../support/react-html.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function safePoints(bytes: Uint8Array): number[] {
  const position = trackHtml();

  return Array.from({ length: bytes.length + 1 }, (_, index) => {
    const safe = position.toSafePoint_(bytes.subarray(index, index), 0) === 0;
    position.read_(bytes.subarray(index, index + 1), 0);

    return safe ? [index] : [];
  }).flat();
}

function unsafeInjections(page: string, prefix = "", suffix = ""): string[] {
  const before = parseHtml(`${prefix}${page}${suffix}`);
  const bytes = encoder.encode(page);

  return safePoints(bytes)
    .map((offset) => {
      const head = decoder.decode(bytes.subarray(0, offset));
      const tail = decoder.decode(bytes.subarray(offset));

      return `${prefix}${head}${INJECTED_SCRIPT}${tail}${suffix}`;
    })
    .filter((injected) => {
      const after = parseHtml(injected);

      return (
        after.mode !== before.mode ||
        after.tree !== before.tree ||
        after.injected.join(",") !== "run"
      );
    });
}

describe("the points where trackHtml lets a script go, for any HTML that React writes", () => {
  it("run the script and change nothing else the browser builds, in a document", () => {
    fc.assert(
      fc.property(reactDocument, (page) => {
        expect(unsafeInjections(page)).toStrictEqual([]);
      }),
      { numRuns: 1500 }
    );
  });

  it("run the script and change nothing else the browser builds, in an element", () => {
    fc.assert(
      fc.property(reactBody, (content) => {
        expect(unsafeInjections(content, ROOT_PREFIX, ROOT_SUFFIX)).toStrictEqual([]);
      }),
      { numRuns: 1500 }
    );
  });
});
