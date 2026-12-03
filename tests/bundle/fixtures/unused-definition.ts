import { createQueryClient, defineQueries } from "../../../src/index.ts";

defineQueries("unused-marker", {
  list: () => {
    return [];
  },
});

const todoQueries = defineQueries("used-marker", {
  list: () => {
    return [];
  },
});

await createQueryClient().query(todoQueries.list());
