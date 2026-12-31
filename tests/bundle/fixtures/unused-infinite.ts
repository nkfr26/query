import { defineQueries, infinite } from "../../../src/index.ts";
import { createTestClient } from "../../support/client.ts";
import { todoQueries } from "./queries.ts";

defineQueries("projects", {
  list: infinite({
    fn: (_, { pageParam }) => {
      return { data: [], nextCursor: pageParam + 1 };
    },
    initialPageParam: 0,
    getNextPageParam: ({ lastPage }) => {
      return lastPage.nextCursor;
    },
  }),
});

await createTestClient().query(todoQueries.detail(1));
