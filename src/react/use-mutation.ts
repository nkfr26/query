import { useMemo, useState } from "react";

import { INTERNAL } from "../core/types.ts";
import type {
  MutationArgs,
  MutationDefinition,
  MutationResult,
  OptimisticMutationCall,
} from "../core/types.ts";
import { useQueryClient } from "./provider.tsx";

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
    previous: MutationResult<T, E> | null,
    payload: ActionPayload<I>
  ) => Promise<MutationResult<T, E> | null>;
}

export function useMutation<I, T, E>(mutation: MutationDefinition<I, T, E>): Mutation<I, T, E> {
  const client = useQueryClient();
  const [escalated, setEscalated] = useState<{ readonly error: unknown } | null>(null);

  const result = useMemo((): Mutation<I, T, E> => {
    const run = async (call: Partial<OptimisticMutationCall<I>> | undefined) => {
      try {
        return await mutation[INTERNAL](client, call);
      } catch (error) {
        setEscalated({ error });
        throw error;
      }
    };

    return {
      mutate: async (...[call]) => {
        return await run(call);
      },
      action: async (_previous, payload) => {
        return payload === "reset" ? null : await run(payload);
      },
    };
  }, [client, mutation]);

  if (escalated !== null) {
    throw escalated.error;
  }

  return result;
}
