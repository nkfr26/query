import { useTransition } from "react";

import { useQuery } from "../../src/index.ts";
import { projectQueries } from "./queries.ts";

export function Projects() {
  const { data, fetchNextPage, hasNextPage } = useQuery(projectQueries.list());
  const [isPending, startTransition] = useTransition();

  return (
    <>
      {data.pages.flatMap((group) => {
        return group.data.map((project) => {
          return <p key={project.id}>{project.name}</p>;
        });
      })}
      <button
        type="button"
        onClick={() => {
          startTransition(async () => {
            await fetchNextPage();
          });
        }}
        disabled={!hasNextPage || isPending}
      >
        {(() => {
          if (isPending) {
            return "Loading more...";
          }

          if (hasNextPage) {
            return "Load More";
          }

          return "Nothing more to load";
        })()}
      </button>
    </>
  );
}
