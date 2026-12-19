import { useMemo, useState } from "react";

import { INTERNAL } from "../core/types.ts";
import type {
  MutationArgs,
  MutationDefinition,
  MutationResult,
  OptimisticMutationCall,
} from "../core/types.ts";
import { useQueryClient } from "./query-provider.tsx";

type ActionPayload<I> =
  | (undefined extends I
      ? Partial<OptimisticMutationCall<I>> | undefined
      : OptimisticMutationCall<I>)
  | "reset";

interface Mutation<I, T, E> {
  readonly mutate: (
    ...call: MutationArgs<I, OptimisticMutationCall<I>>
  ) => Promise<MutationResult<T, E>>;
  readonly action: (
    previousState: MutationResult<T, E> | null,
    actionPayload: ActionPayload<I>
  ) => Promise<MutationResult<T, E> | null>;
}

export function useMutation<I, T, E>(mutation: MutationDefinition<I, T, E>): Mutation<I, T, E> {
  const client = useQueryClient();
  const [escalated, setEscalated] = useState<{ readonly error_: unknown } | null>(null);

  const result = useMemo((): Mutation<I, T, E> => {
    const run = async (call: Partial<OptimisticMutationCall<I>> | undefined) => {
      try {
        return await mutation[INTERNAL](client, call);
      } catch (error) {
        setEscalated({ error_: error });
        throw error;
      }
    };

    return {
      mutate: async (...[call]) => {
        return await run(call);
      },
      action: async (_previousState, actionPayload) => {
        return actionPayload === "reset" ? null : await run(actionPayload);
      },
    };
  }, [client, mutation]);

  if (escalated !== null) {
    throw escalated.error_;
  }

  return result;
}
