import { hold } from "./optimistic.ts";
import type { OptimisticLayer, OptimisticWrite } from "./optimistic.ts";
import { INVALIDATE_AWAIT, INVALIDATE_ONLY, INVALIDATE_SKIP, isUpdater } from "./query-client.ts";
import type { QueryClient, QueryClientInternals, ToError } from "./query-client.ts";
import { attempt } from "./report-global-error.ts";
import { ENTRY, INTERNAL } from "./types.ts";
import type {
  MutationDefinition,
  MutationError,
  MutationResult,
  OptimisticMutationCall,
  QueryEntry,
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
  readonly awaits?: Invalidates<I, R>;
  readonly updates?: (context: {
    readonly input: I;
    readonly data: Awaited<R>;
    readonly set: QueryClient["set"];
    readonly remove: QueryClient["remove"];
  }) => void;
  readonly toError?: ToError<E>;
}

function isScopeList<I, R>(scopes: Invalidates<I, R>): scopes is readonly QueryScope[] {
  return Array.isArray(scopes);
}

function resolveScopes<I, R>(
  scopes: Invalidates<I, R>,
  context: { readonly input: I; readonly data: Awaited<R> }
): readonly QueryScope[] {
  return isScopeList(scopes) ? scopes : scopes(context);
}

function matchesAny(scopes: readonly QueryScope[], entry: QueryEntry): boolean {
  return scopes.some((scope) => {
    return matchQuery(scope, entry);
  });
}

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
        sets.push({ scope_: scope, updater_: updater as OptimisticWrite["updater_"] });
      },
    });

    return { sets_: sets, clears_: clears, done_: done };
  });
}

async function invalidateAfter<I, R>(
  client: QueryClient,
  { invalidates, awaits, updates }: MutationOptions<I, R, unknown>,
  context: { readonly input: I; readonly data: Awaited<R> },
  prediction: OptimisticLayer | undefined
): Promise<void> {
  const internals = client[INTERNAL];
  const written = new Set<string>();

  const targets =
    prediction?.sets_.map(({ scope_ }) => {
      return scope_;
    }) ?? [];

  const scopes = attempt((): readonly QueryScope[] | undefined => {
    updates?.({
      ...context,
      set: (scope, value) => {
        for (const key of internals.set_(scope, value)) {
          written.add(key);
        }
      },
      remove: (entry) => {
        client.remove(entry);
        written.add(entry[ENTRY].queryHash_);
      },
    });

    return invalidates === undefined ? undefined : resolveScopes(invalidates, context);
  });

  const waits =
    awaits === undefined
      ? undefined
      : attempt(() => {
          return resolveScopes(awaits, context);
        });

  const refetches = internals.invalidate_([...(scopes ?? [undefined]), ...targets], (entry) => {
    const { queryHash_, definition_ } = entry[ENTRY];

    if (written.has(queryHash_)) {
      return INVALIDATE_SKIP;
    }

    if (matchesAny(targets, entry)) {
      return INVALIDATE_AWAIT;
    }

    if (scopes === undefined && definition_.staleTime_ === Infinity) {
      return INVALIDATE_SKIP;
    }

    return waits === undefined || matchesAny(waits, entry) ? INVALIDATE_AWAIT : INVALIDATE_ONLY;
  });

  const awaiting = new Set(refetches.keys());

  if (prediction !== undefined) {
    prediction.keys_ = awaiting;
  }

  await Promise.all(
    [...refetches].map(async ([key, refetch]) => {
      await refetch;
      awaiting.delete(key);
    })
  );
}

async function execute<I, R, E>(
  definition: MutationOptions<I, R, E>,
  internals: QueryClientInternals,
  input: I
): Promise<MutationResult<Awaited<R>, E>> {
  try {
    return { success: true, data: await definition.fn(input) };
  } catch (error) {
    // SAFETY: without the definition's toError, E is MutationError, which the client's toError
    // returns, and which is Error when no client toError can be given.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const toError = (definition.toError ?? internals.toError_ ?? toErrorByDefault) as ToError<E>;

    try {
      return { success: false, error: toError(error) };
    } catch {
      throw error;
    }
  }
}

export function defineMutation<I = void, R = unknown>(
  options: MutationFn<I, R> | (MutationOptions<I, R, never> & { readonly toError?: undefined })
): MutationDefinition<I, Awaited<R>, MutationError>;
export function defineMutation<I, R, E>(
  options: MutationOptions<I, R, E> & { readonly toError: ToError<E> }
): MutationDefinition<I, Awaited<R>, E>;
/* #__NO_SIDE_EFFECTS__ */
export function defineMutation<I, R, E>(
  options: MutationFn<I, R> | MutationOptions<I, R, E>
): MutationDefinition<I, Awaited<R>, E> {
  const definition = "fn" in options ? options : { fn: options };

  return {
    [INTERNAL]: async (client, call) => {
      const internals = client[INTERNAL];
      const clears = internals.clears_();
      // SAFETY: MutationArgs lets a call leave out `input` only when undefined is an I.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const input = call?.input as I;
      const { promise: done, resolve: end } = Promise.withResolvers<undefined>();
      const prediction = predict(call?.optimistic, clears, done);
      const release = prediction === undefined ? undefined : hold(client, prediction);

      try {
        const result = await execute(definition, internals, input);

        if (result.success && internals.clears_() === clears) {
          await invalidateAfter(client, definition, { input, data: result.data }, prediction);
        }

        return result;
      } finally {
        release?.();
        end(undefined);
      }
    },
  };
}
