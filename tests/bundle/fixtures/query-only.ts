import { createTestClient } from "../../support/client.ts";
import { todoQueries } from "./queries.ts";

const client = createTestClient();

await client.query(todoQueries.detail(1));
