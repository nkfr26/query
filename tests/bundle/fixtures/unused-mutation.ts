import { createTestClient } from "../../support/client.ts";
import { todoQueries } from "./todos.ts";

await createTestClient().query(todoQueries.detail(1));
