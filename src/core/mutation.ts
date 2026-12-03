import type { QueryClient, QueryClientInternals, ToError } from "./client.ts";
import { ENTRY, INTERNAL } from "./types.ts";
import type { MutationDefinition, MutationError, QueryScope } from "./types.ts";

type MutationFn<I, R> = (input: I) => R;

type Invalidates<I, R> =
  | readonly QueryScope[]
  | ((context: { readonly input: I; readonly data: Awaited<R> }) => readonly QueryScope[]);

interface MutationOptions<I, R, E> {
  readonly fn: MutationFn<I, R>;
  readonly invalidates?: Invalidates<I, R>;
  readonly updates?: (context: {
    readonly input: I;
    readonly data: Awaited<R>;
    readonly set: QueryClient["set"];
  }) => void;
  readonly toError?: ToError<E>;
}

function isScopeList<I, R>(invalidates: Invalidates<I, R>): invalidates is readonly QueryScope[] {
  return Array.isArray(invalidates);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the default receives whatever the mutation's fn threw
function toErrorByDefault(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error), { cause: error });
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an app function may throw any value
function report(error: unknown) {
  if (typeof reportError === "undefined") {
    queueMicrotask(() => {
      throw error;
    });
  } else {
    reportError(error);
  }
}

async function invalidateAfter<I, R>(
  internals: QueryClientInternals,
  { invalidates, updates }: MutationOptions<I, R, unknown>,
  context: { readonly input: I; readonly data: Awaited<R> }
): Promise<void> {
  const written = new Set<string>();
  let scopes: readonly QueryScope[] | undefined;

  try {
    updates?.({
      ...context,
      set: (scope, value) => {
        for (const key of internals.set(scope, value)) {
          written.add(key);
        }
      },
    });
    scopes =
      invalidates === undefined || isScopeList(invalidates) ? invalidates : invalidates(context);
  } catch (error) {
    report(error);
    scopes = undefined;
  }

  await internals.invalidate(scopes ?? [undefined], (entry) => {
    const { key, definition } = entry[ENTRY];

    return written.has(key) || (scopes === undefined && definition.staleTime === Infinity);
  });
}

/* #__NO_SIDE_EFFECTS__ */
export function defineMutation<I = void, R = unknown, E = MutationError>(
  options: MutationFn<I, R> | MutationOptions<I, R, E>
): MutationDefinition<I, Awaited<R>, E> {
  const definition = "fn" in options ? options : { fn: options };

  return {
    [INTERNAL]: async (client, call) => {
      const internals = client[INTERNAL];
      const clears = internals.clears();
      // SAFETY: MutationArgs lets a call leave out `input` only when undefined is an I.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const input = call?.input as I;
      let data: Awaited<R>;

      try {
        data = await definition.fn(input);
      } catch (error) {
        // SAFETY: without the definition's toError, E is MutationError, which the client's toError
        // returns, and which is Error when no client toError can be given.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const toError = (definition.toError ?? internals.toError ?? toErrorByDefault) as ToError<E>;
        let converted: E;

        try {
          converted = toError(error);
        } catch {
          throw error;
        }

        return { success: false, error: converted };
      }

      if (internals.clears() === clears) {
        await invalidateAfter(internals, definition, { input, data });
      }

      return { success: true, data };
    },
  };
}
