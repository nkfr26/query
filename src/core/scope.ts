import { DEFINITION, ENTRY, NAMESPACE } from "./types.ts";
import type { QueryEntry, QueryScope } from "./types.ts";

export interface ScopeDescription {
  readonly namespace: string;
  readonly definition?: string;
  readonly input?: unknown;
}

export function describeScope(scope: QueryScope): ScopeDescription {
  if (ENTRY in scope) {
    const { definition, input } = scope[ENTRY];

    return { namespace: definition.namespace, definition: definition.name, input };
  }

  if (DEFINITION in scope) {
    const { namespace, name } = scope[DEFINITION];

    return { namespace, definition: name };
  }

  return { namespace: scope[NAMESPACE] };
}

export function covers(scope: QueryScope, entry: QueryEntry): boolean {
  if (ENTRY in scope) {
    return scope[ENTRY].key === entry[ENTRY].key;
  }

  const { namespace, definition } = describeScope(scope);
  const { namespace: entryNamespace, name } = entry[ENTRY].definition;

  return entryNamespace === namespace && (definition === undefined || name === definition);
}
