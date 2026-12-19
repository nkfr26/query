import { DEFINITION, ENTRY, NAMESPACE } from "./types.ts";
import type { QueryScope } from "./types.ts";

export interface ScopeDescription {
  readonly namespace: string;
  readonly definition?: string;
  readonly input?: unknown;
}

export function describeScope(scope: QueryScope): ScopeDescription {
  if (ENTRY in scope) {
    const { definition_, input_ } = scope[ENTRY];

    return { namespace: definition_.namespace_, definition: definition_.name_, input: input_ };
  }

  if (DEFINITION in scope) {
    const { namespace_, name_ } = scope[DEFINITION];

    return { namespace: namespace_, definition: name_ };
  }

  return { namespace: scope[NAMESPACE] };
}
