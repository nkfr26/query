import { scopeTree } from "../lib/figures.ts";
import { useFigureTexts } from "../lib/use-figure-texts.ts";

function ScopeLabel({ name, kind }: { name: string; kind: string }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3">
      <code>{name}</code>
      <span className="text-fd-muted-foreground text-xs">{kind}</span>
    </div>
  );
}

export function ScopeTree() {
  const text = useFigureTexts().scopes;

  return (
    <figure className="not-prose bg-fd-muted my-6 grid gap-2.5 rounded-lg border p-3 text-xs sm:grid-cols-2 sm:text-sm">
      <div className="sm:col-span-2">
        <ScopeLabel name={scopeTree.namespace} kind={text.namespace} />
      </div>
      {scopeTree.definitions.map(({ name, entries }) => {
        return (
          <div key={name} className="bg-fd-card grid gap-2 rounded-md border p-2.5">
            <ScopeLabel name={name} kind={text.definition} />
            {entries.map((entry) => {
              return (
                <div key={entry} className="bg-fd-background rounded-md border p-2.5">
                  <ScopeLabel name={entry} kind={text.entry} />
                </div>
              );
            })}
          </div>
        );
      })}
    </figure>
  );
}
