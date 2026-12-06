import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { defineMutation } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

type Outcome =
  | { readonly kind: "resolved"; readonly value: unknown }
  | { readonly kind: "rejected"; readonly error: unknown };

async function outcomeOf(promise: Promise<unknown>): Promise<Outcome> {
  try {
    return { kind: "resolved", value: await promise };
  } catch (error) {
    return { kind: "rejected", error };
  }
}

const converted = { kind: "converted" };

const toErrors = {
  client: undefined,
  returns: () => {
    return converted;
  },
  throws: () => {
    throw new Error("toError failed");
  },
};

describe("a mutation's result, for any value fn returns or throws and any toError", () => {
  it("is success with the data, failure with what toError returns, or a rejection with what fn threw", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.anything({ withNullPrototype: true }),
        fc.constantFrom<keyof typeof toErrors>("client", "returns", "throws"),
        async (succeeds, value, toError) => {
          const fn = async () => {
            await Promise.resolve();

            if (!succeeds) {
              throw value;
            }

            return value;
          };

          const convert = toErrors[toError];

          const mutation =
            convert === undefined
              ? defineMutation({ fn, invalidates: [] })
              : defineMutation({ fn, invalidates: [], toError: convert });

          const outcome = await outcomeOf(createTestClient().mutate(mutation));

          const byDefault =
            value instanceof Error
              ? value
              : new Error(Object(value) === value ? undefined : String(value), { cause: value });

          const expected: Record<keyof typeof toErrors, Outcome> = {
            client: { kind: "resolved", value: { success: false, error: byDefault } },
            returns: { kind: "resolved", value: { success: false, error: converted } },
            throws: { kind: "rejected", error: value },
          };

          expect(outcome).toStrictEqual(
            succeeds
              ? { kind: "resolved", value: { success: true, data: value } }
              : expected[toError]
          );
        }
      ),
      { numRuns: 1000 }
    );
  });
});
