import { defineQueries, infinite } from "../../../src/index.ts";
import { createTestClient } from "../../support/client.ts";

interface ProjectPage {
  data: string[];
  nextCursor?: number;
}

const projectQueries = defineQueries("projects", {
  list: infinite({
    fn: async (_, { signal, pageParam }) => {
      const response = await fetch(`/api/projects?cursor=${pageParam}`, { signal });
      const page: ProjectPage = { data: [await response.text()] };

      return page;
    },
    initialPageParam: 0,
    getNextPageParam: ({ lastPage }) => {
      return lastPage.nextCursor;
    },
  }),
});

const client = createTestClient();

await client.query(projectQueries.list());
