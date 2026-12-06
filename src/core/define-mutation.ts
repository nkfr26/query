import type { OptimisticLayer, OptimisticWrite } from "./optimistic.ts";
import { isUpdater } from "./query-client.ts";
import type { QueryClient, QueryClientInternals, ToError } from "./query-client.ts";
import { attempt } from "./report-global-error.ts";
import { ENTRY, INTERNAL } from "./types.ts";
import type {
  MutationDefinition,
  MutationError,
  MutationResult,
  OptimisticMutationCall,
  QueryScope,
} from "./types.ts";
import { matchQuery } from "./utils.ts";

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
  return error instanceof Error
    ? error
    : new Error(Object(error) === error ? undefined : String(error), { cause: error });
}

function predict(
  optimistic: OptimisticMutationCall<unknown>["optimistic"],
  clears: number,
  done: Promise<undefined>
): OptimisticLayer | undefined {
  if (optimistic === undefined) {
    return undefined;
  }

  const sets: OptimisticWrite[] = [];

  return attempt((): OptimisticLayer => {
    optimistic({
      set: (scope, value) => {
        const updater = isUpdater(value)
          ? value
          : () => {
              return value;
            };

        // SAFETY: the updater only ever runs on the data and input of the entries in its scope,
        // which have the types it was written for.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        sets.push({ scope, updater: updater as OptimisticWrite["updater"] });
      },
    });

    return { sets, clears, done, keys: "all" };
  });
}

async function invalidateAfter<I, R>(
  internals: QueryClientInternals,
  { invalidates, updates }: MutationOptions<I, R, unknown>,
  context: { readonly input: I; readonly data: Awaited<R> },
  prediction: OptimisticLayer | undefined
): Promise<void> {
  const written = new Set<string>();
  const refetching = new Set<string>();

  if (prediction !== undefined) {
    prediction.keys = refetching;
  }

  const targets =
    prediction?.sets.map(({ scope }) => {
      return scope;
    }) ?? [];

  const scopes = attempt((): readonly QueryScope[] | undefined => {
    updates?.({
      ...context,
      set: (scope, value) => {
        for (const key of internals.set(scope, value)) {
          written.add(key);
        }
      },
    });

    return invalidates === undefined || isScopeList(invalidates)
      ? invalidates
      : invalidates(context);
  });

  await internals.invalidate(
    [...(scopes ?? [undefined]), ...targets],
    (entry) => {
      const { key, definition } = entry[ENTRY];

      const targeted = targets.some((scope) => {
        return matchQuery(scope, entry);
      });

      return (
        written.has(key) || (scopes === undefined && definition.staleTime === Infinity && !targeted)
      );
    },
    (key, settled) => {
      refetching.add(key);
      void settled.then(() => {
        return refetching.delete(key);
      });
    }
  );
}

async function execute<I, R, E>(
  definition: MutationOptions<I, R, E>,
  internals: QueryClientInternals,
  input: I
): Promise<MutationResult<Awaited<R>, E>> {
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

  return { success: true, data };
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
      const { promise: done, resolve: end } = Promise.withResolvers<undefined>();
      const prediction = predict(call?.optimistic, clears, done);

      if (prediction !== undefined) {
        internals.hold(prediction);
      }

      try {
        const result = await execute(definition, internals, input);

        if (result.success && internals.clears() === clears) {
          await invalidateAfter(internals, definition, { input, data: result.data }, prediction);
        }

        return result;
      } finally {
        if (prediction !== undefined) {
          internals.release(prediction);
        }

        end(undefined);
      }
    },
  };
}
