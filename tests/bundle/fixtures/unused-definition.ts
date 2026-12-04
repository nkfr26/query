import { defineQueries } from "../../../src/index.ts";
import { createTestClient } from "../../support/client.ts";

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

await createTestClient().query(todoQueries.list());
